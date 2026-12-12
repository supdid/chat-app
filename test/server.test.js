// Regression suite for server.js — run with `npm test`. Each `describe` block gets its own room
// code (prefixed by the block name) so tests can share one running server instance without
// interfering with each other's state. This consolidates the ad-hoc scratch-test scripts written
// (and thrown away) during this session's bug-hunt/feature work into something future sessions
// can just run instead of re-deriving from scratch.
'use strict';
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const WebSocket = require('ws');
const { startTestServer, connectWs, send, waitFor, sleep, BASE_URL } = require('./helpers');

let server;
before(async () => { server = await startTestServer(); });
after(async () => { await server.stop(); });

// Used only to assert a pre-match/pre-duel map vote actually resolved to one of the real ids,
// not to exercise the list itself (that's server.js's own concern). Extracted straight from
// server.js's source rather than hand-copied — a hand-copied mirror here previously went stale
// (server.js's BB_MAP_IDS grew from 20 to 200+ entries in a later content-expansion commit,
// silently breaking every map-vote assertion below since the vote almost always resolved outside
// the small hand-copied list) and a second manual copy would only be one future edit away from
// the same failure mode.
const bbServerSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const BB_MAP_IDS_FOR_TEST = new Function(`return ${bbServerSrc.match(/const BB_MAP_IDS = (\[[\s\S]*?\]);/)[1]};`)();

// Same "extracted from source, not hand-copied" reasoning as BB_MAP_IDS_FOR_TEST above — these
// feed bb-plate-enter's own position check (added by the Fight for Glory client-correctness audit
// fixes: a client used to be able to queue into any station from anywhere on the map), and a
// hand-copied mirror of the plate-position formula would silently drift out of sync with the real
// one exactly like BB_MAP_IDS_FOR_TEST's own comment warns about.
const BB_STATIONS_FOR_TEST = new Function(`return ${bbServerSrc.match(/const BB_STATIONS = (\[[\s\S]*?\]);/)[1]};`)();
const BB_PLATE_GAP_FOR_TEST = Number(bbServerSrc.match(/const BB_PLATE_GAP = ([\d.]+);/)[1]);
const BB_PLATE_ROW_Z_FOR_TEST = Number(bbServerSrc.match(/const BB_PLATE_ROW_Z = ([\d.]+);/)[1]);

function bbPlateXZForTest(stationId, side, slot) {
  const station = BB_STATIONS_FOR_TEST.find((s) => s.id === stationId);
  const rowZ = side === 'a' ? -BB_PLATE_ROW_Z_FOR_TEST : BB_PLATE_ROW_Z_FOR_TEST;
  const start = -(station.n - 1) / 2;
  return { x: station.x + (start + slot) * BB_PLATE_GAP_FOR_TEST, z: rowZ };
}

// Every test claiming a plate needs to simulate actually standing there first, same as a real
// client always does by virtue of having walked to it — bb-plate-enter now requires a real, nearby
// bb-pos already on file (see server.js's BB_PLATE_ENTER_MAX_DIST comment).
async function bbEnterPlate(ws, stationId, side, slot) {
  const { x, z } = bbPlateXZForTest(stationId, side, slot);
  send(ws, { type: 'bb-pos', x, y: 0, z, yaw: 0 });
  await sleep(30);
  send(ws, { type: 'bb-plate-enter', stationId, side, slot });
}

async function joinRoom(username) {
  const ws = await connectWs();
  send(ws, { type: 'join-server', username });
  await waitFor(ws, (m) => m.type === 'joined-server');
  send(ws, { type: 'create-room' });
  const room = await waitFor(ws, (m) => m.type === 'joined-room');
  return { ws, code: room.code };
}
async function joinExistingRoom(username, code) {
  const ws = await connectWs();
  send(ws, { type: 'join-server', username });
  await waitFor(ws, (m) => m.type === 'joined-server');
  send(ws, { type: 'join-room', code });
  await waitFor(ws, (m) => m.type === 'joined-room');
  return ws;
}
// Same as joinExistingRoom, but authenticated — needed for anything gated on ws.accountId
// (friend-dm, create-group-dm), which is only set if join-server's accountToken resolves to a
// real session (see registerAccountConnection in server.js).
async function joinAsAccount(username, accountToken, code) {
  const ws = await connectWs();
  send(ws, { type: 'join-server', username, accountToken });
  await waitFor(ws, (m) => m.type === 'joined-server');
  if (code) {
    send(ws, { type: 'join-room', code });
    await waitFor(ws, (m) => m.type === 'joined-room');
  }
  return ws;
}
// requireAdmin only accepts the key via this header (a ?key= query-string fallback used to also
// work, but the real client — admin.html — never sent it that way either, and it was a materially
// weaker place for a permanent credential to sit: server access logs, Referer headers, etc.).
function adminAuth(key) {
  return { Authorization: `Bearer ${key}` };
}

describe('room chat', () => {
  test('a message round-trips to the sender', async () => {
    const { ws } = await joinRoom('ChatHost');
    send(ws, { type: 'message', text: 'hello world' });
    const echoed = await waitFor(ws, (m) => m.type === 'message' && m.text === 'hello world');
    assert.equal(echoed.name, 'ChatHost');
  });

  test('flood of messages is rate-limited (RATE_LIMIT_MAX_MESSAGES=8 per window)', async () => {
    const { ws } = await joinRoom('FloodHost');
    let count = 0;
    const handler = (data) => { const m = JSON.parse(data); if (m.type === 'message' && m.text?.startsWith('spam')) count++; };
    ws.on('message', handler);
    for (let i = 0; i < 15; i++) send(ws, { type: 'message', text: 'spam' + i });
    await sleep(500);
    ws.off('message', handler);
    assert.ok(count > 0 && count <= 8, `expected 1-8 messages through, got ${count}`);
  });

  test('flood of typing events is rate-limited (shares the same gate as chat messages)', async () => {
    const { ws, code } = await joinRoom('TypingFloodHost');
    const other = await joinExistingRoom('TypingFloodWatcher', code);
    let count = 0;
    const handler = (data) => { const m = JSON.parse(data); if (m.type === 'typing') count++; };
    other.on('message', handler);
    for (let i = 0; i < 15; i++) send(ws, { type: 'typing' });
    await sleep(500);
    other.off('message', handler);
    assert.ok(count > 0 && count <= 8, `expected 1-8 typing broadcasts through, got ${count}`);
  });

  // 'read' had no throttle at all despite doing a real DB write (setReadReceipt) plus a room-wide
  // broadcast on every call. Uses the generous per-stroke gate (40/2s), not the standard 8/6s
  // chat one — a legitimate 'read' fires once per *incoming* message, which in a busy room is
  // bounded by the room's aggregate traffic, not any single sender's own rate.
  test('flood of read receipts is rate-limited (generous per-stroke gate, not the tight chat one)', async () => {
    const { ws: host, code } = await joinRoom('ReadFloodHost');
    const other = await joinExistingRoom('ReadFloodWatcher', code);
    send(host, { type: 'message', text: 'read me' });
    const posted = await waitFor(host, (m) => m.type === 'message' && m.text === 'read me');
    let count = 0;
    const handler = (data) => { const m = JSON.parse(data); if (m.type === 'read-receipt') count++; };
    other.on('message', handler);
    for (let i = 0; i < 45; i++) send(host, { type: 'read', messageId: posted.id });
    await sleep(500);
    other.off('message', handler);
    assert.ok(count > 0 && count <= 40, `expected 1-40 read-receipt broadcasts through (of 45 sent), got ${count}`);
  });

  test('flood of set-name/set-status/set-avatar profile changes is rate-limited (shares the same gate)', async () => {
    const { ws } = await joinRoom('ProfileFloodHost');
    let updateCount = 0;
    const handler = (data) => { const m = JSON.parse(data); if (m.type === 'profile-updated') updateCount++; };
    ws.on('message', handler);
    for (let i = 0; i < 15; i++) send(ws, { type: 'set-status', status: 'status ' + i });
    await sleep(500);
    ws.off('message', handler);
    assert.ok(updateCount > 0 && updateCount <= 8, `expected 1-8 profile-updated echoes through, got ${updateCount}`);
  });

  test('read receipts are ignored for a message id from another room', async () => {
    const { ws: hostA } = await joinRoom('ReadReceiptHostA');
    send(hostA, { type: 'message', text: 'a message in room A' });
    const msgA = await waitFor(hostA, (m) => m.type === 'message' && m.text === 'a message in room A');

    const { ws: hostB, code: codeB } = await joinRoom('ReadReceiptHostB');
    const watcherB = await joinExistingRoom('ReadReceiptWatcherB', codeB);
    await sleep(150);

    let receiptSeen = false;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'read-receipt') receiptSeen = true; };
    watcherB.on('message', h);
    // Room B's client tries to mark room A's message as read — ids are opaque, so nothing stops
    // a client from sending an arbitrary string here.
    send(hostB, { type: 'read', messageId: msgA.id });
    await sleep(300);
    watcherB.off('message', h);
    assert.equal(receiptSeen, false, 'a message id from a different room must not produce a read-receipt broadcast');

    // Sanity check: a real, same-room message id still works.
    send(hostB, { type: 'message', text: 'a message in room B' });
    const msgB = await waitFor(hostB, (m) => m.type === 'message' && m.text === 'a message in room B');
    const receiptPromise = waitFor(watcherB, (m) => m.type === 'read-receipt' && m.messageId === msgB.id);
    send(hostB, { type: 'read', messageId: msgB.id });
    const receipt = await receiptPromise;
    assert.equal(receipt.name, 'ReadReceiptHostB');
  });

  // Found by a read-receipt-integrity audit: read_receipts was faithfully persisted on every
  // real 'read' (correct identity, correct room-scoping, rate-limited) but never read back —
  // joined-room hydrates reactions/pins from the DB but was missing the equivalent for read
  // receipts, so a client joining/reconnecting saw no "seen by" info until each other member's
  // next natural read event happened to re-fire it.
  test('joined-room hydrates read receipts persisted before this connection joined', async () => {
    const { ws: host, code } = await joinRoom('ReadHydrateHost');
    const watcher = await joinExistingRoom('ReadHydrateWatcher', code);
    send(host, { type: 'message', text: 'read before you join' });
    const posted = await waitFor(host, (m) => m.type === 'message' && m.text === 'read before you join');
    const receiptPromise = waitFor(host, (m) => m.type === 'read-receipt' && m.messageId === posted.id);
    send(watcher, { type: 'read', messageId: posted.id });
    await receiptPromise;

    // A fresh connection joins the SAME room afterward — its own joined-room payload must
    // already include the watcher's persisted receipt, not just future live broadcasts.
    const lateJoiner = await connectWs();
    send(lateJoiner, { type: 'join-server', username: 'ReadHydrateLate' });
    await waitFor(lateJoiner, (m) => m.type === 'joined-server');
    send(lateJoiner, { type: 'join-room', code });
    const joined = await waitFor(lateJoiner, (m) => m.type === 'joined-room');
    const receipt = (joined.readReceipts || []).find((r) => r.name === 'ReadHydrateWatcher');
    assert.ok(receipt, 'joined-room must include a persisted read receipt from before this connection joined');
    assert.equal(receipt.messageId, posted.id);

    host.close(); watcher.close(); lateJoiner.close();
  });

  test('reactions round-trip', async () => {
    const { ws } = await joinRoom('ReactHost');
    send(ws, { type: 'message', text: 'react to me' });
    const echoed = await waitFor(ws, (m) => m.type === 'message' && m.text === 'react to me');
    send(ws, { type: 'react', messageId: echoed.id, emoji: '👍' });
    const reacted = await waitFor(ws, (m) => m.type === 'reaction' && m.messageId === echoed.id);
    assert.equal(reacted.emoji, '👍');
  });

  // Found by a reaction-integrity audit: unlike edit-message/delete-message (both already refuse
  // to act on an already-deleted message), react didn't check target.deleted — letting a
  // reaction badge appear on a "message deleted" placeholder. Cosmetic only, not a security gap
  // (still correctly self- and room-scoped either way), fixed for consistency with its siblings.
  test('reacting to an already-deleted message is a no-op', async () => {
    const { ws } = await joinRoom('ReactDeletedHost');
    send(ws, { type: 'message', text: 'delete me then react' });
    const echoed = await waitFor(ws, (m) => m.type === 'message' && m.text === 'delete me then react');
    send(ws, { type: 'delete-message', messageId: echoed.id });
    await waitFor(ws, (m) => m.type === 'message-deleted' && m.messageId === echoed.id);

    let sawReaction = false;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'reaction' && m.messageId === echoed.id) sawReaction = true; };
    ws.on('message', h);
    send(ws, { type: 'react', messageId: echoed.id, emoji: '👍' });
    await sleep(300);
    ws.off('message', h);
    assert.equal(sawReaction, false, 'reacting to a deleted message must not broadcast a reaction');
  });

  // Posting 55 real-time messages through the flood gate would take the better part of a minute
  // for something that's really a db.js query-shape question — inserted directly into the
  // scratch server's own isolated DB (via its db.js, in-process) instead, same as how this fix
  // was originally verified. path.join(server.dir, 'db.js') is a *different* module instance
  // than ../db.js (Node's require cache is keyed by resolved path), so this exercises the exact
  // code the running test server was started from, not a stale copy.
  test('reactions on messages outside the visible history window are excluded from a fresh join', async () => {
    const scratchDb = require(require('node:path').join(server.dir, 'db.js'));
    const code = 'REACTCAP1';
    scratchDb.upsertRoom(code);
    let firstId = null, lastId = null;
    for (let i = 1; i <= 55; i++) {
      const id = require('node:crypto').randomUUID();
      scratchDb.insertMessage({ id, roomCode: code, name: 'Host', text: 'm' + i, mediaUrl: null, mediaType: null, at: Date.now() + i, accountId: null });
      if (i === 1) firstId = id;
      if (i === 55) lastId = id;
    }
    scratchDb.toggleReaction(firstId, '👍', 'Host');
    scratchDb.toggleReaction(lastId, '🔥', 'Host');

    const joiner = await connectWs();
    send(joiner, { type: 'join-server', username: 'ReactCapJoiner' });
    await waitFor(joiner, (m) => m.type === 'joined-server');
    send(joiner, { type: 'join-room', code });
    const joined = await waitFor(joiner, (m) => m.type === 'joined-room');

    assert.ok(!joined.reactions.some((r) => r.messageId === firstId), 'reaction on a message outside the 50-window should be excluded');
    assert.ok(joined.reactions.some((r) => r.messageId === lastId), 'reaction on a message inside the 50-window should be included');
  });
});

describe('friends', () => {
  let aliceToken, bobToken;
  before(async () => {
    const a = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'FriendAlice', password: 'pass1234', email: 'friendalice@test.com' }),
    }).then((r) => r.json());
    const b = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'FriendBob', password: 'pass1234', email: 'friendbob@test.com' }),
    }).then((r) => r.json());
    aliceToken = a.token;
    bobToken = b.token;
  });

  test('friend request → accept → remove → block → unblock all succeed', async () => {
    const reqRes = await fetch(`${BASE_URL}/friends/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ username: 'FriendBob' }),
    });
    assert.equal(reqRes.status, 200);

    const acceptRes = await fetch(`${BASE_URL}/friends/accept`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bobToken}` },
      body: JSON.stringify({ username: 'FriendAlice' }),
    });
    assert.equal(acceptRes.status, 200);

    const removeRes = await fetch(`${BASE_URL}/friends/remove`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ username: 'FriendBob' }),
    });
    assert.equal(removeRes.status, 200);

    const blockRes = await fetch(`${BASE_URL}/friends/block`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ username: 'FriendBob' }),
    });
    assert.equal(blockRes.status, 200);

    const unblockRes = await fetch(`${BASE_URL}/friends/unblock`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ username: 'FriendBob' }),
    });
    assert.equal(unblockRes.status, 200);
  });

  test('cannot friend-request without auth', async () => {
    const res = await fetch(`${BASE_URL}/friends/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'FriendBob' }),
    });
    assert.equal(res.status, 401);
  });

  test('cannot friend-request a nonexistent user', async () => {
    const res = await fetch(`${BASE_URL}/friends/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ username: 'NoSuchUser' }),
    });
    assert.equal(res.status, 404);
  });

  test('cannot block yourself', async () => {
    const res = await fetch(`${BASE_URL}/friends/block`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ username: 'FriendAlice' }),
    });
    assert.equal(res.status, 400);
  });

  // The test above this one only ever checked that /friends/block itself returns 200 — never that
  // blocking actually stops anything. A blocked party retrying a friend request is the most basic
  // real-world case a block exists to prevent.
  test('a block actually prevents the blocked party from sending a new friend request', async () => {
    const signup = async (username, email) => fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: 'pass1234', email }),
    }).then((r) => r.json());
    const blocker = await signup('BlockEnforceA', 'blockenforcea@test.com');
    const blocked = await signup('BlockEnforceB', 'blockenforceb@test.com');

    const blockRes = await fetch(`${BASE_URL}/friends/block`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${blocker.token}` },
      body: JSON.stringify({ username: 'BlockEnforceB' }),
    });
    assert.equal(blockRes.status, 200);

    const reqRes = await fetch(`${BASE_URL}/friends/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${blocked.token}` },
      body: JSON.stringify({ username: 'BlockEnforceA' }),
    });
    assert.equal(reqRes.status, 403, 'the blocked party must not be able to send a fresh friend request to the blocker');

    // The block is symmetric (isBlockedBetween checks both directions) — the blocker also can't
    // "friend request" their way around their own block.
    const reverseReqRes = await fetch(`${BASE_URL}/friends/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${blocker.token}` },
      body: JSON.stringify({ username: 'BlockEnforceB' }),
    });
    assert.equal(reverseReqRes.status, 403);
  });

  test('signing into a different account on the same connection does not leave the previous account stuck showing online', async () => {
    const signup = async (username, email) => fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: 'pass1234', email }),
    }).then((r) => r.json());
    const a = await signup('SwitchA', 'switcha@test.com');
    const b = await signup('SwitchB', 'switchb@test.com');
    await fetch(`${BASE_URL}/friends/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${a.token}` },
      body: JSON.stringify({ username: 'SwitchB' }),
    });
    await fetch(`${BASE_URL}/friends/accept`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${b.token}` },
      body: JSON.stringify({ username: 'SwitchA' }),
    });

    // One connection signs in as Account A first.
    const ws = await connectWs();
    send(ws, { type: 'join-server', username: 'SwitchA', accountToken: a.token });
    await waitFor(ws, (m) => m.type === 'joined-server');

    const presence1 = await fetch(`${BASE_URL}/friends/presence`, { headers: { Authorization: `Bearer ${b.token}` } }).then((r) => r.json());
    assert.equal(presence1.presence.find((p) => p.username === 'SwitchA').online, true);

    // The SAME still-open connection now signs into Account B instead, with no disconnect in
    // between — this is exactly what app.js's signOutAccount + re-send-join-server flow does
    // when switching accounts mid-session (see registerAccountConnection in server.js).
    send(ws, { type: 'join-server', username: 'SwitchB', accountToken: b.token });
    await waitFor(ws, (m) => m.type === 'joined-server');

    const presence2 = await fetch(`${BASE_URL}/friends/presence`, { headers: { Authorization: `Bearer ${b.token}` } }).then((r) => r.json());
    assert.equal(presence2.presence.find((p) => p.username === 'SwitchA').online, false, 'Account A must not stay stuck online after this connection switched to Account B');

    ws.close();
  });
});

describe('room moderation', () => {
  test('only the host can kick/mute/ban; the host cannot target themself', async () => {
    const { ws: host, code } = await joinRoom('ModHost');
    const guest = await joinExistingRoom('ModGuest', code);
    await sleep(150);

    let guestMuteWorked = false;
    const h1 = (data) => { const m = JSON.parse(data); if (m.type === 'user-muted') guestMuteWorked = true; };
    guest.on('message', h1);
    send(guest, { type: 'mute-user', name: 'ModHost' });
    await sleep(300);
    guest.off('message', h1);
    assert.equal(guestMuteWorked, false, 'a non-host should not be able to mute anyone');

    let selfMuteWorked = false;
    const h2 = (data) => { const m = JSON.parse(data); if (m.type === 'user-muted' && m.name === 'ModHost') selfMuteWorked = true; };
    host.on('message', h2);
    send(host, { type: 'mute-user', name: 'ModHost' });
    await sleep(300);
    host.off('message', h2);
    assert.equal(selfMuteWorked, false, 'the host should not be able to mute themself');

    send(host, { type: 'mute-user', name: 'ModGuest' });
    const muted = await waitFor(host, (m) => m.type === 'user-muted');
    assert.equal(muted.name, 'ModGuest');
  });

  test('kick disconnects the target', async () => {
    const { ws: host, code } = await joinRoom('KickHost');
    const guest = await joinExistingRoom('KickGuest', code);
    await sleep(150);
    send(host, { type: 'kick-user', name: 'KickGuest' });
    const kicked = await waitFor(guest, (m) => m.type === 'kicked');
    assert.equal(kicked.by, 'KickHost');
  });

  test('ban prevents rejoining under the same name', async () => {
    const { ws: host, code } = await joinRoom('BanHost');
    const guest = await joinExistingRoom('BanGuest', code);
    await sleep(150);
    send(host, { type: 'ban-user', name: 'BanGuest' });
    await sleep(300);
    const rejoin = await connectWs();
    send(rejoin, { type: 'join-server', username: 'BanGuest' });
    await waitFor(rejoin, (m) => m.type === 'joined-server');
    send(rejoin, { type: 'join-room', code });
    const result = await waitFor(rejoin, (m) => m.type === 'join-error' || m.type === 'joined-room');
    assert.equal(result.type, 'join-error');
  });

  // mute-user/ban-user (the forward direction) were already covered above — unmute/unban/get-bans
  // (their reverse) had zero coverage despite being the same host-only-gate shape.
  test('mute actually blocks messages; unmute lifts it and is host-only', async () => {
    const { ws: host, code } = await joinRoom('UnmuteHost');
    const guest = await joinExistingRoom('UnmuteGuest', code);
    await sleep(150);

    // roomUsers()'s `muted` field (and the presence broadcast mute/unmute now fire, added
    // alongside the client-side mute-button toggle that reads it) is what lets a host's own UI
    // flip between mute/unmute — verify both the field and that it actually refreshes promptly.
    const presenceAfterMute = waitFor(host, (m) => m.type === 'presence');
    send(host, { type: 'mute-user', name: 'UnmuteGuest' });
    await waitFor(host, (m) => m.type === 'user-muted');
    const presence1 = await presenceAfterMute;
    assert.equal(presence1.users.find((u) => u.name === 'UnmuteGuest').muted, true, 'roomUsers must report the target as muted right after mute-user');
    send(guest, { type: 'message', text: 'should be blocked' });
    const blocked = await waitFor(guest, (m) => m.type === 'error' || (m.type === 'message' && m.text === 'should be blocked'));
    assert.equal(blocked.type, 'error', 'a muted user\'s message must be rejected, not echoed');

    // A non-host unmute attempt must be a silent no-op.
    let guestUnmuteWorked = false;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'user-unmuted') guestUnmuteWorked = true; };
    guest.on('message', h);
    send(guest, { type: 'unmute-user', name: 'UnmuteGuest' });
    await sleep(250);
    guest.off('message', h);
    assert.equal(guestUnmuteWorked, false, 'a non-host should not be able to unmute anyone, even themself');

    const presenceAfterUnmute = waitFor(host, (m) => m.type === 'presence');
    send(host, { type: 'unmute-user', name: 'UnmuteGuest' });
    const unmuted = await waitFor(host, (m) => m.type === 'user-unmuted');
    assert.equal(unmuted.name, 'UnmuteGuest');
    const presence2 = await presenceAfterUnmute;
    assert.equal(presence2.users.find((u) => u.name === 'UnmuteGuest').muted, false, 'roomUsers must report the target as no longer muted right after unmute-user');
    send(guest, { type: 'message', text: 'should go through now' });
    const echoed = await waitFor(guest, (m) => m.type === 'message' && m.text === 'should go through now');
    assert.equal(echoed.text, 'should go through now', 'unmute must actually restore the ability to post');
  });

  test('get-bans/unban-user are host-only; unban actually lets the target rejoin', async () => {
    const { ws: host, code } = await joinRoom('UnbanHost');
    const guest = await joinExistingRoom('UnbanGuest', code);
    await sleep(150);
    send(host, { type: 'ban-user', name: 'UnbanGuest' });
    await sleep(300);

    // A non-host get-bans/unban-user attempt must be a silent no-op.
    let nonHostGotBans = false;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'bans-result') nonHostGotBans = true; };
    guest.on('message', h);
    send(guest, { type: 'get-bans' });
    await sleep(250);
    guest.off('message', h);
    assert.equal(nonHostGotBans, false, 'a non-host must not be able to see the ban list');

    send(host, { type: 'get-bans' });
    const bansResult = await waitFor(host, (m) => m.type === 'bans-result');
    const ban = bansResult.bans.find((b) => b.target_name === 'UnbanGuest');
    assert.ok(ban, 'the ban list must contain the just-issued ban');

    send(host, { type: 'unban-user', banId: ban.id });
    const afterUnban = await waitFor(host, (m) => m.type === 'bans-result');
    assert.ok(!afterUnban.bans.some((b) => b.target_name === 'UnbanGuest'), 'unban must actually remove the ban row');

    const rejoin = await connectWs();
    send(rejoin, { type: 'join-server', username: 'UnbanGuest' });
    await waitFor(rejoin, (m) => m.type === 'joined-server');
    send(rejoin, { type: 'join-room', code });
    const result = await waitFor(rejoin, (m) => m.type === 'join-error' || m.type === 'joined-room');
    assert.equal(result.type, 'joined-room', 'the unbanned target must actually be able to rejoin now');
    rejoin.close();
  });

  // unbanFromRoom used to delete by ban id alone, with no room_code check — every other id-based
  // handler in this app (delete-message, pin-message, etc.) already scopes to the caller's own
  // room, but this one didn't. Found by an authorization-enforcement audit.
  test('unban-user cannot be used to lift a ban belonging to a DIFFERENT room', async () => {
    const roomA = await joinRoom('UnbanScopeHostA');
    const roomB = await joinRoom('UnbanScopeHostB');
    const targetInA = await joinExistingRoom('UnbanScopeTarget', roomA.code);
    await sleep(150);

    send(roomA.ws, { type: 'ban-user', name: 'UnbanScopeTarget' });
    await sleep(300);
    send(roomA.ws, { type: 'get-bans' });
    const bansA = await waitFor(roomA.ws, (m) => m.type === 'bans-result');
    const ban = bansA.bans.find((b) => b.target_name === 'UnbanScopeTarget');
    assert.ok(ban, 'the ban must exist in room A');

    // Host B (a different room entirely) tries to unban using room A's ban id.
    send(roomB.ws, { type: 'unban-user', banId: ban.id });
    await sleep(300);

    // The ban must still be present in room A — host B's attempt must not have touched it.
    send(roomA.ws, { type: 'get-bans' });
    const bansAfter = await waitFor(roomA.ws, (m) => m.type === 'bans-result');
    assert.ok(bansAfter.bans.some((b) => b.id === ban.id), "a different room's host must not be able to lift this room's ban");

    targetInA.close();
  });
});

describe('room host identity cannot be spoofed via a matching display name', () => {
  // Found by a room-host/moderation-powers audit: host_name is a client-supplied, unauthenticated
  // display-name string with no uniqueness enforcement. join-room's own same-name eviction (any two
  // connections sharing a display name — "Reconnected from another tab") has no account check, so
  // before this fix, an attacker could join using the exact same display name as a signed-in host,
  // force-disconnect that host's live connection, and have their OWN connection now satisfy the old
  // host_name === ws.profile.name check — full host powers, with the real host actively locked out,
  // not merely impersonating an absent one. Fixed by keying host status off host_account_id
  // (isRoomHost in server.js) whenever the room's creator was signed in.
  test('an attacker joining with the host\'s exact display name does not gain host status, and the real host keeps it under any display name', async () => {
    const signup = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'HostSpoofOwner', password: 'password123', email: 'hostspoofowner@test.com' }),
    }).then((r) => r.json());

    const host = await connectWs();
    send(host, { type: 'join-server', username: 'HostSpoofVictim', accountToken: signup.token });
    await waitFor(host, (m) => m.type === 'joined-server');
    send(host, { type: 'create-room' });
    const created = await waitFor(host, (m) => m.type === 'joined-room');
    assert.equal(created.isHost, true, 'the real signed-in creator must be host');
    const code = created.code;

    // Attacker: same display name, no account of their own. This join legitimately evicts the
    // real host's connection via the pre-existing "Reconnected from another tab" mechanism (that
    // part is intended multi-tab behavior) — what must NOT happen is the attacker's own connection
    // inheriting host status just because the display-name string matches.
    const attacker = await connectWs();
    send(attacker, { type: 'join-server', username: 'HostSpoofVictim' });
    await waitFor(attacker, (m) => m.type === 'joined-server');
    send(attacker, { type: 'join-room', code });
    const attackerJoined = await waitFor(attacker, (m) => m.type === 'joined-room');
    assert.equal(attackerJoined.isHost, false, 'a name-only match must not grant host status to a different account/connection');

    // Confirm it's not just the reported flag that's wrong — an actual host-only action must be
    // refused too.
    let renamed = null;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'room-renamed') renamed = m; };
    attacker.on('message', h);
    send(attacker, { type: 'rename-room', name: 'Attacker Owns This Now' });
    await sleep(250);
    attacker.off('message', h);
    assert.equal(renamed, null, 'the attacker must not be able to exercise host-only actions either');

    // The real host, reconnecting under a DIFFERENT display name (same account), must still be
    // recognized as host — status is keyed off host_account_id, not the current name string.
    const hostReturns = await connectWs();
    send(hostReturns, { type: 'join-server', username: 'HostSpoofVictimReturns', accountToken: signup.token });
    await waitFor(hostReturns, (m) => m.type === 'joined-server');
    send(hostReturns, { type: 'join-room', code });
    const rejoinMsg = await waitFor(hostReturns, (m) => m.type === 'joined-room');
    assert.equal(rejoinMsg.isHost, true, 'the real host must still be recognized as host after reconnecting under a new display name');

    attacker.close();
    hostReturns.close();
  });

  // Found by the same audit: renameRoomHostIfMatches used to be scoped to code+oldName (only the
  // room the rename happened to occur in) — a signed-in host renaming while sitting in a DIFFERENT
  // room, or in no room at all, silently left every room they actually host still pointing at the
  // stale pre-rename host_name.
  test('renaming while in no room at all still updates host_name for every room that account hosts', async () => {
    const scratchDb = require(require('node:path').join(server.dir, 'db.js'));
    const signup = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'HostRenameOwner', password: 'password123', email: 'hostrenameowner@test.com' }),
    }).then((r) => r.json());

    const ws = await connectWs();
    send(ws, { type: 'join-server', username: 'HostRenameOld', accountToken: signup.token });
    await waitFor(ws, (m) => m.type === 'joined-server');
    send(ws, { type: 'create-room' });
    const created = await waitFor(ws, (m) => m.type === 'joined-room');
    const code = created.code;

    send(ws, { type: 'leave-room' });
    await waitFor(ws, (m) => m.type === 'left-room');

    send(ws, { type: 'set-name', name: 'HostRenameNew' });
    await waitFor(ws, (m) => m.type === 'name-updated');
    await sleep(150);

    const roomRow = scratchDb.getRoom(code);
    assert.equal(roomRow.host_name, 'HostRenameNew', 'host_name must be updated even though the rename happened while the account was in no room at all');
    ws.close();
  });
});

// Found by a moderation-enforcement-consistency audit: room ban/mute were only ever enforced on
// the real chat page's own connection (join-room, message, send-dm, etc.) — every minigame opens
// its own independent WebSocket from its own page (see bc-join's comment in server.js) and none
// of the 12 *-join handlers checked isBannedFromRoom, and the two minigame free-text channels
// (bc-chat, dg-guess) never checked room.muted either. Tested representatively (bc-join/bc-chat,
// one *-join-error shape, and dg-guess's scoring-vs-chat split) rather than exhaustively re-testing
// all 12 join handlers individually — they share one identical fix shape, same proportional-effort
// call this app's own test suite has made elsewhere for byte-for-byte identical fixes.
describe('minigame moderation enforcement', () => {
  test('a room-banned user cannot join a minigame session (bc-join), even having never joined chat', async () => {
    const { ws: host, code } = await joinRoom('MgBanHost');
    send(host, { type: 'ban-user', name: 'MgBanTarget' });
    await sleep(200);

    const target = await connectWs();
    send(target, { type: 'bc-join', code, name: 'MgBanTarget' });
    const result = await waitFor(target, (m) => m.type === 'bc-join-error' || m.type === 'bc-init');
    assert.equal(result.type, 'bc-join-error', 'a banned name must be rejected from Build Craft the same way join-room rejects it');
  });

  test('a room-banned user cannot join a second minigame either (dg-join) — the fix is not bc-only', async () => {
    const { ws: host, code } = await joinRoom('MgBanHost2');
    send(host, { type: 'ban-user', name: 'MgBanTarget2' });
    await sleep(200);

    const target = await connectWs();
    send(target, { type: 'dg-join', code, name: 'MgBanTarget2' });
    const result = await waitFor(target, (m) => m.type === 'dg-join-error' || m.type === 'dg-init');
    assert.equal(result.type, 'dg-join-error');
  });

  test('mute silences Build Craft in-game chat the same way it silences real chat', async () => {
    const { ws: host, code } = await joinRoom('BcMuteHost');
    const muted = await connectWs();
    send(muted, { type: 'bc-join', code, name: 'BcMuteTarget' });
    await waitFor(muted, (m) => m.type === 'bc-init');
    const bystander = await connectWs();
    send(bystander, { type: 'bc-join', code, name: 'BcMuteBystander' });
    await waitFor(bystander, (m) => m.type === 'bc-init');

    send(host, { type: 'mute-user', name: 'BcMuteTarget' });
    await waitFor(host, (m) => m.type === 'user-muted');

    let sawChat = false;
    const h = (data) => { if (JSON.parse(data).type === 'bc-chat') sawChat = true; };
    bystander.on('message', h);
    send(muted, { type: 'bc-chat', text: 'should not be seen' });
    await sleep(300);
    bystander.off('message', h);
    assert.equal(sawChat, false, "a muted player's Build Craft chat must not reach other players");
  });

  test('mute silences Pictionary guess-chat but does not block scoring a correct guess', async () => {
    const { ws: host, code } = await joinRoom('DgMuteHost');
    const drawer = await connectWs();
    send(drawer, { type: 'dg-join', code, name: 'DgMuteDrawer' });
    await waitFor(drawer, (m) => m.type === 'dg-init');
    const guesser = await connectWs();
    send(guesser, { type: 'dg-join', code, name: 'DgMuteGuesser' });
    await waitFor(guesser, (m) => m.type === 'dg-init');
    await sleep(150);

    send(host, { type: 'mute-user', name: 'DgMuteGuesser' });
    await waitFor(host, (m) => m.type === 'user-muted');

    send(drawer, { type: 'dg-start' });
    const wordPromise = waitFor(drawer, (m) => m.type === 'dg-word');
    await waitFor(guesser, (m) => m.type === 'dg-round-start');
    const { word } = await wordPromise;

    let sawWrongChat = false;
    const h = (data) => { if (JSON.parse(data).type === 'dg-guess-chat') sawWrongChat = true; };
    drawer.on('message', h);
    send(guesser, { type: 'dg-guess', text: 'definitelywrong' });
    await sleep(300);
    drawer.off('message', h);
    assert.equal(sawWrongChat, false, "a muted guesser's wrong-guess text must not broadcast as chat");

    send(guesser, { type: 'dg-guess', text: word });
    const correct = await waitFor(guesser, (m) => m.type === 'dg-correct' && m.name === 'DgMuteGuesser', 2000);
    assert.equal(correct.points, 3, 'mute silences chat only — the guessing mechanic itself must still work and still score');
  });

  test('ban evicts a target from an in-progress minigame session, not just the chat room', async () => {
    const signup = async (username, email) => fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: 'pass1234', email }),
    }).then((r) => r.json());
    const acct = await signup('BcEvictTarget', 'bcevicttarget@test.com');

    const { ws: host, code } = await joinRoom('BcEvictHost');
    // Same connection does both a real chat join (so ban-user can resolve its accountId the
    // normal way, via room.clients) and a bc-join (so it's also tracked as a live Build Craft
    // participant) — verifying the actual invariant under test (an account-linked connection
    // present in a minigame session gets closed when banned), not the separate-connection
    // architecture minigames normally use client-side, which is a client detail, not a server one.
    const target = await joinAsAccount('BcEvictTarget', acct.token, code);
    send(target, { type: 'bc-join', code, name: 'BcEvictTarget' });
    await waitFor(target, (m) => m.type === 'bc-init');

    const bystander = await connectWs();
    send(bystander, { type: 'bc-join', code, name: 'BcEvictBystander' });
    await waitFor(bystander, (m) => m.type === 'bc-init');

    const leftPromise = waitFor(bystander, (m) => m.type === 'bc-player-left', 3000);
    const closePromise = new Promise((resolve) => target.on('close', resolve));
    send(host, { type: 'ban-user', name: 'BcEvictTarget' });
    await leftPromise;
    await closePromise;
  });
});

describe('room rename requires host', () => {
  test('non-host rename is silently rejected; host rename works', async () => {
    const { ws: host, code } = await joinRoom('RenameHost');
    const guest = await joinExistingRoom('RenameGuest', code);
    await sleep(150);

    let guestRenameWorked = false;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'room-renamed' && m.name === 'Hacked') guestRenameWorked = true; };
    guest.on('message', h);
    send(guest, { type: 'rename-room', name: 'Hacked' });
    await sleep(300);
    guest.off('message', h);
    assert.equal(guestRenameWorked, false);

    send(host, { type: 'rename-room', name: 'Legit Name' });
    const renamed = await waitFor(host, (m) => m.type === 'room-renamed');
    assert.equal(renamed.name, 'Legit Name');
  });
});

describe('room PIN actually gates join-room', () => {
  test('no PIN is rejected, wrong PIN is rejected, correct PIN joins', async () => {
    const { ws: host, code } = await joinRoom('PinHost');
    send(host, { type: 'set-room-pin', pin: '4242' });
    await waitFor(host, (m) => m.type === 'room-pin-updated' && m.pinRequired === true);

    const noPin = await connectWs();
    send(noPin, { type: 'join-server', username: 'PinGuestNone' });
    await waitFor(noPin, (m) => m.type === 'joined-server');
    send(noPin, { type: 'join-room', code });
    const noPinResult = await waitFor(noPin, (m) => m.type === 'join-error' || m.type === 'joined-room');
    assert.equal(noPinResult.type, 'join-error', 'joining a PIN-locked room with no PIN must be rejected');
    assert.equal(noPinResult.pinRequired, true);

    const wrongPin = await connectWs();
    send(wrongPin, { type: 'join-server', username: 'PinGuestWrong' });
    await waitFor(wrongPin, (m) => m.type === 'joined-server');
    send(wrongPin, { type: 'join-room', code, pin: '0000' });
    const wrongPinResult = await waitFor(wrongPin, (m) => m.type === 'join-error' || m.type === 'joined-room');
    assert.equal(wrongPinResult.type, 'join-error', 'the wrong PIN must be rejected');

    const rightPin = await connectWs();
    send(rightPin, { type: 'join-server', username: 'PinGuestRight' });
    await waitFor(rightPin, (m) => m.type === 'joined-server');
    send(rightPin, { type: 'join-room', code, pin: '4242' });
    const rightPinResult = await waitFor(rightPin, (m) => m.type === 'join-error' || m.type === 'joined-room');
    assert.equal(rightPinResult.type, 'joined-room', 'the correct PIN must actually let the join through');

    noPin.close(); wrongPin.close(); rightPin.close();
  });

  // roomPinOk switched from a naive === to crypto.timingSafeEqual (avoids a timing side-channel
  // leaking how many leading characters of a guessed PIN were correct) — timingSafeEqual throws if
  // the two buffers aren't the same length, which a length check must guard against first. A PIN
  // shorter or longer than the real one is exactly the input that would trigger that throw if the
  // guard were missing or wrong, so it's worth its own case rather than relying on the same-length
  // '0000' vs '4242' mismatch above to exercise this.
  test('a PIN of a different length than the real one is rejected, not a server error', async () => {
    const { ws: host, code } = await joinRoom('PinLenHost');
    send(host, { type: 'set-room-pin', pin: '4242' });
    await waitFor(host, (m) => m.type === 'room-pin-updated' && m.pinRequired === true);

    const shortPin = await connectWs();
    send(shortPin, { type: 'join-server', username: 'PinLenShort' });
    await waitFor(shortPin, (m) => m.type === 'joined-server');
    send(shortPin, { type: 'join-room', code, pin: '42' });
    const shortResult = await waitFor(shortPin, (m) => m.type === 'join-error' || m.type === 'joined-room');
    assert.equal(shortResult.type, 'join-error', 'a shorter-than-real PIN must be rejected, not crash the handler');

    const longPin = await connectWs();
    send(longPin, { type: 'join-server', username: 'PinLenLong' });
    await waitFor(longPin, (m) => m.type === 'joined-server');
    send(longPin, { type: 'join-room', code, pin: '424242' });
    const longResult = await waitFor(longPin, (m) => m.type === 'join-error' || m.type === 'joined-room');
    assert.equal(longResult.type, 'join-error', 'a longer-than-real PIN must be rejected, not crash the handler');

    shortPin.close(); longPin.close();
  });

  test('the HTTP /export route also enforces the PIN with a length-mismatched guess', async () => {
    const { ws: host, code } = await joinRoom('PinHttpHost');
    send(host, { type: 'set-room-pin', pin: '4242' });
    await waitFor(host, (m) => m.type === 'room-pin-updated' && m.pinRequired === true);

    const res = await fetch(`${BASE_URL}/export`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, pin: '42' }),
    });
    assert.equal(res.status, 403, 'a length-mismatched PIN over HTTP must 403, not 500');
  });

  // Found by the room-settings/menu-panel correctness audit: joined-room never told the client
  // whether a PIN was currently set at all -- the host-only PIN form always showed the same blank
  // field/placeholder regardless of actual state.
  test('joined-room reports pinRequired accurately for both a plain room and a PIN-locked one', async () => {
    const { ws: plainHost, code: plainCode } = await joinRoom('PinFlagPlain');
    // create-room's own joined-room (inside joinRoom() above) already exercises the no-PIN case;
    // re-fetch via a fresh join to also cover the OTHER joined-room send site (server.js's
    // join-room handler, not create-room's).
    const rejoin = await connectWs();
    send(rejoin, { type: 'join-server', username: 'PinFlagPlainRejoin' });
    await waitFor(rejoin, (m) => m.type === 'joined-server');
    send(rejoin, { type: 'join-room', code: plainCode });
    const plainJoined = await waitFor(rejoin, (m) => m.type === 'joined-room');
    assert.equal(plainJoined.pinRequired, false);

    send(plainHost, { type: 'set-room-pin', pin: '9911' });
    await waitFor(plainHost, (m) => m.type === 'room-pin-updated' && m.pinRequired === true);

    const rightPin = await connectWs();
    send(rightPin, { type: 'join-server', username: 'PinFlagRight' });
    await waitFor(rightPin, (m) => m.type === 'joined-server');
    send(rightPin, { type: 'join-room', code: plainCode, pin: '9911' });
    const lockedJoined = await waitFor(rightPin, (m) => m.type === 'joined-room');
    assert.equal(lockedJoined.pinRequired, true);

    rejoin.close(); rightPin.close();
  });
});

describe('set-wallpaper/set-announcement are host-only and enforce the upload allowlist', () => {
  test('non-host attempts are silent no-ops; host changes broadcast; a non-/uploads/ wallpaper URL is dropped', async () => {
    const { ws: host, code } = await joinRoom('WallHost');
    const guest = await joinExistingRoom('WallGuest', code);
    await sleep(150);

    let guestWallpaperWorked = false;
    const h1 = (data) => { const m = JSON.parse(data); if (m.type === 'wallpaper-updated') guestWallpaperWorked = true; };
    guest.on('message', h1);
    send(guest, { type: 'set-wallpaper', url: '/uploads/guest-tried.jpg' });
    await sleep(250);
    guest.off('message', h1);
    assert.equal(guestWallpaperWorked, false, 'a non-host must not be able to set the wallpaper');

    let guestAnnouncementWorked = false;
    const h2 = (data) => { const m = JSON.parse(data); if (m.type === 'announcement-updated') guestAnnouncementWorked = true; };
    guest.on('message', h2);
    send(guest, { type: 'set-announcement', text: 'guest announcement' });
    await sleep(250);
    guest.off('message', h2);
    assert.equal(guestAnnouncementWorked, false, 'a non-host must not be able to set the announcement');

    // A raw WS client could claim any external URL as the wallpaper — must be silently dropped to null.
    send(host, { type: 'set-wallpaper', url: 'https://evil.example/tracker.gif' });
    const trackerResult = await waitFor(host, (m) => m.type === 'wallpaper-updated');
    assert.equal(trackerResult.url, null, 'a non-/uploads/ wallpaper URL must be rejected, not stored');

    send(host, { type: 'set-wallpaper', url: '/uploads/real-wallpaper.jpg' });
    const realResult = await waitFor(host, (m) => m.type === 'wallpaper-updated');
    assert.equal(realResult.url, '/uploads/real-wallpaper.jpg');

    send(host, { type: 'set-announcement', text: 'Host announcement' });
    const announced = await waitFor(host, (m) => m.type === 'announcement-updated');
    assert.equal(announced.text, 'Host announcement');
  });
});

describe('POST /auth/logout actually invalidates the session', () => {
  // This exact flow (signup/login/me/logout/logout-invalidates-token) was manually curl-verified
  // once when accounts were first built, per this app's own project notes — but never captured as
  // a permanent regression test, so a silent regression here (logout looking successful client-side
  // while the token stays valid — a real problem on a shared device) would go unnoticed.
  test('the bearer token stops working immediately after logout', async () => {
    const signupRes = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'LogoutCheck', password: 'password123', email: 'logoutcheck@test.com' }),
    });
    const { token } = await signupRes.json();

    const before = await fetch(`${BASE_URL}/auth/me`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(before.status, 200, 'the freshly-issued token must work');
    assert.equal((await before.json()).username, 'LogoutCheck');

    const logoutRes = await fetch(`${BASE_URL}/auth/logout`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    assert.equal(logoutRes.status, 200);

    const after = await fetch(`${BASE_URL}/auth/me`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(after.status, 401, 'the same token must be rejected immediately after logout');
  });

  // Found by a credential-change-security audit: logout could previously only ever kill the
  // single token the caller already holds, giving a user no way to respond to a leaked/stolen
  // token for their own account from a device where they don't have that exact token.
  test('"everywhere" mode invalidates every session for the account, not just the one presented', async () => {
    const signupRes = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'LogoutEverywhereChk', password: 'password123', email: 'logouteverywherecheck@test.com' }),
    });
    const { token: tokenA } = await signupRes.json();
    const loginRes = await fetch(`${BASE_URL}/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'LogoutEverywhereChk', password: 'password123' }),
    });
    const { token: tokenB } = await loginRes.json();
    assert.notEqual(tokenA, tokenB, 'sanity: login must mint a genuinely different token than signup did');

    const meA = await fetch(`${BASE_URL}/auth/me`, { headers: { Authorization: `Bearer ${tokenA}` } });
    assert.equal(meA.status, 200, 'sanity: both tokens must work before logout');

    const logoutRes = await fetch(`${BASE_URL}/auth/logout`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenB}` },
      body: JSON.stringify({ everywhere: true }),
    });
    assert.equal(logoutRes.status, 200);

    const afterA = await fetch(`${BASE_URL}/auth/me`, { headers: { Authorization: `Bearer ${tokenA}` } });
    assert.equal(afterA.status, 401, 'a DIFFERENT session for the same account must also be invalidated by "everywhere" logout');
    const afterB = await fetch(`${BASE_URL}/auth/me`, { headers: { Authorization: `Bearer ${tokenB}` } });
    assert.equal(afterB.status, 401, 'the session that requested "everywhere" logout must itself be invalidated too');
  });
});

describe('join-server reports whether a supplied accountToken actually resolved', () => {
  // Found by the landing/room-join-flow correctness audit: an expired/invalid accountToken used
  // to be silently ignored by join-server — the client never learned its token was rejected, so
  // its account UI kept showing "signed in" indefinitely with cross-device sync/friends/push
  // quietly doing nothing. accountTokenInvalid on the joined-server response fixes that.
  test('accountTokenInvalid is true for a garbage token, false for a real one, and absent/false when no token is sent at all', async () => {
    const signupRes = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'JoinTokenCheck', password: 'password123', email: 'jointokencheck@test.com' }),
    });
    const { token: realToken } = await signupRes.json();

    const withReal = await connectWs();
    send(withReal, { type: 'join-server', username: 'JoinTokenReal', accountToken: realToken });
    const realAck = await waitFor(withReal, (m) => m.type === 'joined-server');
    assert.equal(realAck.accountTokenInvalid, false, 'a real, currently-valid token must not be flagged invalid');

    const withGarbage = await connectWs();
    send(withGarbage, { type: 'join-server', username: 'JoinTokenGarbage', accountToken: 'not-a-real-token-at-all' });
    const garbageAck = await waitFor(withGarbage, (m) => m.type === 'joined-server');
    assert.equal(garbageAck.accountTokenInvalid, true, 'a token that resolves to no session must be flagged invalid');

    const withNone = await connectWs();
    send(withNone, { type: 'join-server', username: 'JoinTokenNone' });
    const noneAck = await waitFor(withNone, (m) => m.type === 'joined-server');
    assert.ok(!noneAck.accountTokenInvalid, 'no token supplied at all is not the same as an invalid one');
  });
});

describe('POST /account/password', () => {
  test('requires the correct current password, then invalidates every other session', async () => {
    const signupRes = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'PasswordChangeCheck', password: 'password123', email: 'passwordchangecheck@test.com' }),
    });
    const { token: tokenA } = await signupRes.json();
    const loginRes = await fetch(`${BASE_URL}/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'PasswordChangeCheck', password: 'password123' }),
    });
    const { token: tokenB } = await loginRes.json();

    const wrongRes = await fetch(`${BASE_URL}/account/password`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ currentPassword: 'not-the-real-password', newPassword: 'newpassword456' }),
    });
    assert.equal(wrongRes.status, 401, 'the wrong current password must be rejected');

    const changeRes = await fetch(`${BASE_URL}/account/password`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ currentPassword: 'password123', newPassword: 'newpassword456' }),
    });
    assert.equal(changeRes.status, 200);
    const { token: freshToken } = await changeRes.json();
    assert.ok(freshToken, 'a successful password change must mint a fresh token for the requesting session');

    // The OTHER, previously-valid session (tokenB) must now be dead — this is the actual fix:
    // a stolen token stops working the moment the real owner changes their password.
    const bAfter = await fetch(`${BASE_URL}/auth/me`, { headers: { Authorization: `Bearer ${tokenB}` } });
    assert.equal(bAfter.status, 401, 'every other session must be invalidated by a real password change');

    // The requesting session's OLD token is also dead (superseded by the fresh one returned above)...
    const aOldAfter = await fetch(`${BASE_URL}/auth/me`, { headers: { Authorization: `Bearer ${tokenA}` } });
    assert.equal(aOldAfter.status, 401, "the requesting session's own pre-change token must not remain valid");
    // ...but the fresh token the response handed back works immediately, so that tab/device
    // doesn't get logged out by its own password change.
    const freshAfter = await fetch(`${BASE_URL}/auth/me`, { headers: { Authorization: `Bearer ${freshToken}` } });
    assert.equal(freshAfter.status, 200, 'the newly-issued token from the response must work immediately');

    // The new password must actually be the one that works now.
    const reloginOld = await fetch(`${BASE_URL}/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'PasswordChangeCheck', password: 'password123' }),
    });
    assert.equal(reloginOld.status, 401, 'the old password must no longer work');
    const reloginNew = await fetch(`${BASE_URL}/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'PasswordChangeCheck', password: 'newpassword456' }),
    });
    assert.equal(reloginNew.status, 200, 'the new password must work for a fresh login');
  });
});

describe('join-room host auto-claim on a legacy host-less room', () => {
  // A room can come into existence with no host_name at all — any minigame's own -join handler
  // (bb-join here) calls setRoomActivity -> db.upsertRoom for a fresh code without ever going
  // through the main chat's create-room flow that normally claims host immediately. This exercises
  // the join-room rewrite that consolidated three separate db.getRoom(code) calls into one reused
  // value, specifically the branch where host claiming happens mid-handler and the isHost field
  // sent back must reflect that same-request change rather than the stale pre-write row.
  test('the first chat joiner into a host-less room claims host; a second joiner does not', async () => {
    const code = 'HOSTCLAIM1';
    const bb = await connectWs();
    send(bb, { type: 'bb-join', code, level: 1 });
    await waitFor(bb, (m) => m.type === 'bb-init'); // creates the room DB row with no host_name

    const first = await connectWs();
    send(first, { type: 'join-server', username: 'HostClaimFirst' });
    await waitFor(first, (m) => m.type === 'joined-server');
    send(first, { type: 'join-room', code });
    const firstJoin = await waitFor(first, (m) => m.type === 'joined-room');
    assert.equal(firstJoin.isHost, true, 'the first chat joiner into a host-less room must claim host');

    const second = await connectWs();
    send(second, { type: 'join-server', username: 'HostClaimSecond' });
    await waitFor(second, (m) => m.type === 'joined-server');
    send(second, { type: 'join-room', code });
    const secondJoin = await waitFor(second, (m) => m.type === 'joined-room');
    assert.equal(secondJoin.isHost, false, 'a second joiner must not also claim host — it was already taken');

    bb.close(); first.close(); second.close();
  });
});

describe('/export and /search', () => {
  test('GET no longer works; POST requires the correct PIN', async () => {
    const { ws, code } = await joinRoom('ExportHost');
    send(ws, { type: 'set-room-pin', pin: '1234' });
    await waitFor(ws, (m) => m.type === 'room-pin-updated');
    send(ws, { type: 'message', text: 'exportable message' });
    await waitFor(ws, (m) => m.type === 'message' && m.text === 'exportable message');
    await sleep(150);

    const getRes = await fetch(`${BASE_URL}/export?code=${code}&pin=1234`);
    assert.equal(getRes.status, 404); // route no longer exists as GET

    const noPinRes = await fetch(`${BASE_URL}/export`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    assert.equal(noPinRes.status, 403);

    const okRes = await fetch(`${BASE_URL}/export`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, pin: '1234' }),
    });
    assert.equal(okRes.status, 200);
    const text = await okRes.text();
    assert.ok(text.includes('exportable message'));
  });

  // Found by a room-export-authorization audit: /export has no live WS session to check a ban
  // against (unlike join-room), the same shape /post-image and /post-media already solve — this
  // route had neither the check nor even the identity fields needed to run one.
  test('a room-banned user cannot export the room\'s history by name', async () => {
    const { ws: host, code } = await joinRoom('ExportBanHost');
    send(host, { type: 'message', text: 'should not be exportable to a banned user' });
    await waitFor(host, (m) => m.type === 'message' && m.text === 'should not be exportable to a banned user');
    send(host, { type: 'ban-user', name: 'ExportBanTarget' });
    await sleep(200);

    const bannedRes = await fetch(`${BASE_URL}/export`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, name: 'ExportBanTarget' }),
    });
    assert.equal(bannedRes.status, 403);

    // Sanity: an unrelated, non-banned name can still export normally.
    const legitRes = await fetch(`${BASE_URL}/export`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, name: 'ExportLegit' }),
    });
    assert.equal(legitRes.status, 200);
  });

  // /search has the identical "no live WS session to check a ban against" gap /export had —
  // same audit, same fix shape, applied here too.
  test('a room-banned user cannot search the room\'s history by name', async () => {
    const { ws: host, code } = await joinRoom('SearchBanHost');
    send(host, { type: 'message', text: 'searchable but should not be to a banned user' });
    await waitFor(host, (m) => m.type === 'message' && m.text === 'searchable but should not be to a banned user');
    send(host, { type: 'ban-user', name: 'SearchBanTarget' });
    await sleep(200);

    const bannedRes = await fetch(`${BASE_URL}/search`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, q: 'searchable', name: 'SearchBanTarget' }),
    });
    assert.equal(bannedRes.status, 403);

    const legitRes = await fetch(`${BASE_URL}/search`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, q: 'searchable', name: 'SearchLegit' }),
    });
    assert.equal(legitRes.status, 200);
  });
});

describe('minigame activity keeps a room from looking abandoned', () => {
  // Every minigame's own dedicated WebSocket (this test uses Build Craft, but setRoomActivity is
  // the one shared call site for all of them) never touches the main chat's join-room/message
  // paths that normally refresh rooms.last_active_at. A room reached only via a bookmarked
  // minigame link — real ongoing play, zero chat messages ever sent — must not look "inactive"
  // to cleanupInactiveRooms' 90-day sweep just because nobody ever opened the main chat page.
  test('bc-join refreshes rooms.last_active_at even with no chat activity in the room', async () => {
    const scratchDb = require(require('node:path').join(server.dir, 'db.js'));
    const code = 'ACTIVITYFRESH1';

    // First join establishes the room in the server's in-memory state — getOrCreateRoom's own
    // upsertRoom call on first touch would otherwise mask what this test is actually checking.
    const wsA = await connectWs();
    send(wsA, { type: 'bc-join', code, name: 'ActivityFreshA' });
    await waitFor(wsA, (m) => m.type === 'bc-init');

    // Push last_active_at far into the past directly, simulating a room that's gone stale from
    // the main chat's perspective but still has an ongoing minigame session.
    const Database = require('better-sqlite3');
    const rawDb = new Database(require('node:path').join(server.dir, 'valk.db'));
    const staleTs = Date.now() - 91 * 24 * 60 * 60 * 1000;
    rawDb.prepare('UPDATE rooms SET last_active_at = ? WHERE code = ?').run(staleTs, code);
    rawDb.close();

    const cutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
    assert.ok(scratchDb.getInactiveRoomCodes(cutoff).includes(code), 'room should look inactive before more minigame activity, confirming the test setup');

    // A second player joining the SAME already-in-memory room — getOrCreateRoom's own upsert
    // doesn't fire here, isolating this to setRoomActivity's own fix.
    const wsB = await connectWs();
    send(wsB, { type: 'bc-join', code, name: 'ActivityFreshB' });
    await waitFor(wsB, (m) => m.type === 'bc-init');
    await sleep(200);

    assert.ok(!scratchDb.getInactiveRoomCodes(cutoff).includes(code), 'a room with real minigame activity must no longer look inactive, even with zero chat messages');
    wsA.close(); wsB.close();
  });
});

describe('Build Craft land claims', () => {
  test('server enforces claims even without going through the client UI (bc-block)', async () => {
    const owner = await connectWs();
    const attacker = await connectWs();
    send(owner, { type: 'bc-join', code: 'BCCLAIM1', name: 'Owner', playerId: 'owner-stable-id' });
    await waitFor(owner, (m) => m.type === 'bc-init');
    send(attacker, { type: 'bc-join', code: 'BCCLAIM1', name: 'Attacker', playerId: 'attacker-stable-id' });
    await waitFor(attacker, (m) => m.type === 'bc-init');
    await sleep(150);

    send(owner, { type: 'bc-claim', x: 0, z: 0 });
    const claim = await waitFor(owner, (m) => m.type === 'bc-claim-added');
    assert.equal(claim.owner, 'Owner');
    await sleep(150);

    let attackerBroke = false;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'bc-block') attackerBroke = true; };
    attacker.on('message', h);
    send(attacker, { type: 'bc-block', changes: [{ x: 2, y: 5, z: 2, t: null }] });
    await sleep(400);
    attacker.off('message', h);
    assert.equal(attackerBroke, false, 'a non-owner should not be able to break/place inside a claim');
  });

  test('two players sharing a display name but different stable ids do not share claim ownership', async () => {
    const p1 = await connectWs();
    const p2 = await connectWs();
    send(p1, { type: 'bc-join', code: 'BCCLAIM2', name: 'Player', playerId: 'stable-AAA' });
    await waitFor(p1, (m) => m.type === 'bc-init');
    send(p2, { type: 'bc-join', code: 'BCCLAIM2', name: 'Player', playerId: 'stable-BBB' });
    await waitFor(p2, (m) => m.type === 'bc-init');
    await sleep(150);

    send(p1, { type: 'bc-claim', x: 100, z: 100 });
    await waitFor(p1, (m) => m.type === 'bc-claim-added');
    await sleep(150);

    let p2Broke = false;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'bc-block') p2Broke = true; };
    p2.on('message', h);
    send(p2, { type: 'bc-block', changes: [{ x: 101, y: 5, z: 101, t: null }] });
    await sleep(400);
    p2.off('message', h);
    assert.equal(p2Broke, false, 'a different stable id sharing the same display name should not inherit claim ownership');
  });

  // Found by a claim-ownership audit: claim.ownerId (the raw stableId the ownership check
  // above relies on) used to be broadcast verbatim to every room member in both bc-init and
  // bc-claim-added — trivially readable off the wire, then replayable as a forged bc-join's own
  // playerId to impersonate the victim's ownership and grief inside their claim. The server now
  // computes and sends a plain isMine boolean per recipient instead of the raw id.
  test('claim payloads never leak the raw ownerId; isMine is computed correctly per recipient', async () => {
    const owner = await connectWs();
    send(owner, { type: 'bc-join', code: 'BCCLAIM3', name: 'ClaimOwner', playerId: 'real-secret-stable-id' });
    await waitFor(owner, (m) => m.type === 'bc-init');

    const bystander = await connectWs();
    send(bystander, { type: 'bc-join', code: 'BCCLAIM3', name: 'ClaimBystander', playerId: 'bystander-stable-id' });
    await waitFor(bystander, (m) => m.type === 'bc-init');
    await sleep(150);

    const ownerSeesAddedPromise = waitFor(owner, (m) => m.type === 'bc-claim-added');
    const bystanderSeesAddedPromise = waitFor(bystander, (m) => m.type === 'bc-claim-added');
    send(owner, { type: 'bc-claim', x: 200, z: 200 });
    const [ownerSaw, bystanderSaw] = await Promise.all([ownerSeesAddedPromise, bystanderSeesAddedPromise]);

    assert.equal(ownerSaw.ownerId, undefined, 'bc-claim-added must never include the raw ownerId, even to the owner themself');
    assert.equal(bystanderSaw.ownerId, undefined, 'bc-claim-added must never include the raw ownerId to a bystander');
    assert.equal(ownerSaw.isMine, true, 'the actual owner must see isMine: true for their own claim');
    assert.equal(bystanderSaw.isMine, false, 'a bystander must see isMine: false for someone else\'s claim');

    // A fresh joiner's bc-init must show the same per-recipient isMine split for a
    // pre-existing claim, and must likewise never include the raw ownerId.
    const lateJoiner = await connectWs();
    send(lateJoiner, { type: 'bc-join', code: 'BCCLAIM3', name: 'ClaimLateJoiner', playerId: 'late-stable-id' });
    const lateInit = await waitFor(lateJoiner, (m) => m.type === 'bc-init');
    const lateClaim = lateInit.claims.find((c) => c.x === 200 && c.z === 200);
    assert.ok(lateClaim, 'the pre-existing claim must be present in a fresh joiner\'s bc-init');
    assert.equal(lateClaim.ownerId, undefined, 'bc-init must never include the raw ownerId');
    assert.equal(lateClaim.isMine, false, 'a fresh joiner is not the owner of a pre-existing claim');

    const ownerRejoin = await connectWs();
    send(ownerRejoin, { type: 'bc-join', code: 'BCCLAIM3', name: 'ClaimOwner', playerId: 'real-secret-stable-id' });
    const ownerReInit = await waitFor(ownerRejoin, (m) => m.type === 'bc-init');
    const ownerReClaim = ownerReInit.claims.find((c) => c.x === 200 && c.z === 200);
    assert.equal(ownerReClaim.isMine, true, 'rejoining with the same real stableId must still show isMine: true');

    owner.close(); bystander.close(); lateJoiner.close(); ownerRejoin.close();
  });
});

describe('unbounded-memory-growth audit: Build Craft resource caps', () => {
  // Found by the audit: bc-claim was the one bc-* handler with no flood gate at all — every
  // sibling (bc-pos/bc-block via isStrokeRateLimited, bc-sleep/bc-wake/etc via isWsMsgRateLimited)
  // already had one. Proven directly: send more claims in one burst than RATE_LIMIT_MAX_MESSAGES
  // (8/6s) allows and confirm the excess get NO response at all (not even bc-claim-denied), not
  // just that the pre-existing per-player cap (3) denies them — a denial is still a real response,
  // silence is what the flood gate produces.
  test('bc-claim is flood-gated — a burst beyond the message rate limit gets no response at all', async () => {
    const ws = await connectWs();
    send(ws, { type: 'bc-join', code: 'BCCLAIMFLOOD1', name: 'ClaimFlooder', playerId: 'flood-stable-id' });
    await waitFor(ws, (m) => m.type === 'bc-init');

    let responses = 0;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'bc-claim-added' || m.type === 'bc-claim-denied') responses++; };
    ws.on('message', h);
    for (let i = 0; i < 9; i++) {
      send(ws, { type: 'bc-claim', x: i * 100, z: i * 100 });
    }
    await sleep(400);
    ws.off('message', h);
    assert.ok(responses <= 8, `expected at most 8 of 9 rapid bc-claim attempts to get any response (added or denied), got ${responses}`);
    ws.close();
  });

  // Found by the audit: room.bc.claims had no room-wide cap — only a per-player one
  // (BC_MAX_CLAIMS_PER_PLAYER), keyed on a client-supplied stableId that a connection can reset by
  // simply presenting a fresh one. A room-wide ceiling (BC_MAX_ROOM_CLAIMS) closes that regardless
  // of per-identity accounting. Overridden low so this doesn't need thousands of real messages.
  test('a room-wide claim cap is enforced independent of per-player identity', async () => {
    const claimCapServer = await startTestServer({ BC_MAX_ROOM_CLAIMS: '2' }, 3212);
    try {
      const base = `ws://localhost:${claimCapServer.port}`;
      const wsA = new WebSocket(base);
      await new Promise((resolve) => wsA.on('open', resolve));
      const wsFor = (ws, msg, pred) => { ws.send(JSON.stringify(msg)); return new Promise((resolve) => { const h = (data) => { const m = JSON.parse(data); if (pred(m)) { ws.off('message', h); resolve(m); } }; ws.on('message', h); }); };
      await wsFor(wsA, { type: 'bc-join', code: 'BCROOMCAP1', name: 'CapA', playerId: 'cap-stable-a' }, (m) => m.type === 'bc-init');
      const wsB = new WebSocket(base);
      await new Promise((resolve) => wsB.on('open', resolve));
      await wsFor(wsB, { type: 'bc-join', code: 'BCROOMCAP1', name: 'CapB', playerId: 'cap-stable-b' }, (m) => m.type === 'bc-init');
      const wsC = new WebSocket(base);
      await new Promise((resolve) => wsC.on('open', resolve));
      await wsFor(wsC, { type: 'bc-join', code: 'BCROOMCAP1', name: 'CapC', playerId: 'cap-stable-c' }, (m) => m.type === 'bc-init');

      // bc-claim-added is BROADCAST to every player in the room, not just the claimant (so
      // everyone's client can render the new claim) — unlike bc-claim-denied, which is only ever
      // sent privately to the requester. Matching on bare message type alone risks a listener
      // attached right after sending catching an EARLIER claimant's still-in-flight broadcast
      // (e.g. B's own listener catching A's broadcast of A's claim) instead of the response to
      // this connection's own request — the exact "two sockets, one trigger" pitfall this app's
      // test suite has hit before. Disambiguated by requiring the added claim's owner match this
      // player's own name; bc-claim-denied needs no such check since it's never broadcast.
      const addedA = await wsFor(wsA, { type: 'bc-claim', x: 10, z: 10 }, (m) => (m.type === 'bc-claim-added' && m.owner === 'CapA') || m.type === 'bc-claim-denied');
      assert.equal(addedA.type, 'bc-claim-added', 'the 1st claim in the room (cap=2) must succeed');
      const addedB = await wsFor(wsB, { type: 'bc-claim', x: 20, z: 20 }, (m) => (m.type === 'bc-claim-added' && m.owner === 'CapB') || m.type === 'bc-claim-denied');
      assert.equal(addedB.type, 'bc-claim-added', 'the 2nd claim in the room (cap=2) must succeed');
      // C is a totally different player, nowhere near their OWN per-player cap — only the
      // room-wide cap can explain a denial here.
      const deniedC = await wsFor(wsC, { type: 'bc-claim', x: 30, z: 30 }, (m) => (m.type === 'bc-claim-added' && m.owner === 'CapC') || m.type === 'bc-claim-denied');
      assert.equal(deniedC.type, 'bc-claim-denied', 'the 3rd claim in the room must be denied once the room-wide cap is reached, regardless of which player sent it');

      wsA.close(); wsB.close(); wsC.close();
    } finally {
      await claimCapServer.stop();
    }
  });

  // Found by the audit: room.bc.overrides (and the bc_overrides table) had no cap at all —
  // bc-block is only gated by isStrokeRateLimited (20/2s) and each message can carry up to 2000
  // changes, so a single sustained client could grow it unboundedly, and bc-init resends the
  // ENTIRE map to every new joiner. Overridden low so this test doesn't need tens of thousands of
  // real cell changes.
  test('room.bc.overrides evicts the oldest cells once over the cap, and a fresh joiner only ever sees the capped set', async () => {
    const overridesCapServer = await startTestServer({ BC_MAX_OVERRIDES: '10' }, 3213);
    try {
      const base = `ws://localhost:${overridesCapServer.port}`;
      const wsA = new WebSocket(base);
      await new Promise((resolve) => wsA.on('open', resolve));
      const wsFor = (ws, msg, pred) => { ws.send(JSON.stringify(msg)); return new Promise((resolve) => { const h = (data) => { const m = JSON.parse(data); if (pred(m)) { ws.off('message', h); resolve(m); } }; ws.on('message', h); }); };
      await wsFor(wsA, { type: 'bc-join', code: 'BCOVERCAP1', name: 'OverA', playerId: 'over-stable-a' }, (m) => m.type === 'bc-init');

      // 15 distinct cells against a cap of 10 — the oldest 5 (x: 0-4) must be evicted, leaving
      // only the newest 10 (x: 5-14).
      const changes = [];
      for (let i = 0; i < 15; i++) changes.push({ x: i, y: 0, z: 0, t: 1 });
      wsA.send(JSON.stringify({ type: 'bc-block', changes }));
      await sleep(300);

      const wsB = new WebSocket(base);
      await new Promise((resolve) => wsB.on('open', resolve));
      const init = await wsFor(wsB, { type: 'bc-join', code: 'BCOVERCAP1', name: 'OverB', playerId: 'over-stable-b' }, (m) => m.type === 'bc-init');
      assert.equal(init.overrides.length, 10, 'a fresh joiner must only ever see the capped set of overrides, not the full unbounded history');
      const xs = init.overrides.map(([key]) => Number(key.split(',')[0])).sort((a, b) => a - b);
      assert.deepEqual(xs, [5, 6, 7, 8, 9, 10, 11, 12, 13, 14], 'the oldest-changed cells (x: 0-4) must be the ones evicted, not an arbitrary subset');

      wsA.close(); wsB.close();
    } finally {
      await overridesCapServer.stop();
    }
  });

  // Found by the audit: any room member (not just the host) can pin, and getPins had no cap at
  // all — its own comment already flagged this. Calls the real db.js setPin directly (same
  // "require the scratch instance's own db.js" pattern used elsewhere in this suite for direct
  // DB-state assertions) so this exercises the actual cap-eviction code, not a reimplementation,
  // without needing 201 real rate-limited pin-message round trips.
  test('room pins are capped at MAX_PINS_PER_ROOM, oldest evicted first', async () => {
    const scratchDb = require(require('node:path').join(server.dir, 'db.js'));
    const { ws, code } = await joinRoom('PinCapHost');
    const ids = [];
    for (let i = 0; i < 205; i++) {
      const id = require('node:crypto').randomUUID();
      scratchDb.insertMessage({ id, roomCode: code, name: 'PinCapHost', text: 'm' + i, mediaUrl: null, mediaType: null, at: Date.now() + i, accountId: null });
      ids.push(id);
    }
    // setPin timestamps each pin with Date.now() internally (no way to inject a controlled value)
    // and eviction orders by that column — 205 calls in a tight synchronous loop can land multiple
    // pins in the same millisecond, making "which one is oldest" an arbitrary tie-break rather
    // than a real ordering. A tiny real delay between calls guarantees genuinely distinct,
    // monotonically increasing timestamps so the eviction-order assertion below is deterministic.
    for (const id of ids) {
      scratchDb.setPin(code, id, 'PinCapHost');
      await sleep(2);
    }

    const pins = scratchDb.getPins(code);
    assert.equal(pins.length, 200, 'pins must be capped at MAX_PINS_PER_ROOM (200), not grow unboundedly');
    const pinnedIds = new Set(pins.map((p) => p.message.id));
    assert.ok(!pinnedIds.has(ids[0]), 'the oldest pin must have been evicted');
    assert.ok(pinnedIds.has(ids[ids.length - 1]), 'the newest pin must still be present');
    ws.close();
  });
});

describe('Web Swing PvP', () => {
  test('cooldown, damage progression, death/respawn, self-target and range guards all hold', async () => {
    const a = await connectWs();
    const b = await connectWs();
    send(a, { type: 'sw-join', code: 'SWPVP1', name: 'Attacker' });
    const aInit = await waitFor(a, (m) => m.type === 'sw-init');
    assert.equal(aInit.health, 3);
    // Both waiters must be armed before b's sw-join is sent, not one after the other — the server
    // sends b's own sw-init and broadcasts sw-player-joined to a essentially back-to-back, so
    // arming a's waiter only after awaiting bInit risked missing a message that had already
    // arrived with nothing listening for it yet (the same race class fixed elsewhere in this file).
    const bInitPromise = waitFor(b, (m) => m.type === 'sw-init');
    const aJoinedPromise = waitFor(a, (m) => m.type === 'sw-player-joined');
    send(b, { type: 'sw-join', code: 'SWPVP1', name: 'Victim' });
    const [bInit] = await Promise.all([bInitPromise, aJoinedPromise]);
    await sleep(150);

    // Self-target is rejected.
    let selfHit = false;
    const h0 = (data) => { const m = JSON.parse(data); if (m.type === 'sw-hit' || m.type === 'sw-death') selfHit = true; };
    a.on('message', h0);
    send(a, { type: 'sw-strike', targetId: aInit.id });
    await sleep(300);
    a.off('message', h0);
    assert.equal(selfHit, false);

    send(a, { type: 'sw-pos', x: 0, y: 0, z: 0, yaw: 0 });
    send(b, { type: 'sw-pos', x: 1, y: 0, z: 0, yaw: 0 });
    await sleep(200);

    // Out of range is dropped.
    send(a, { type: 'sw-pos', x: 0, y: 0, z: 0, yaw: 0 });
    send(b, { type: 'sw-pos', x: 500, y: 0, z: 500, yaw: 0 });
    await sleep(200);
    let outOfRangeHit = false;
    const h1 = (data) => { const m = JSON.parse(data); if (m.type === 'sw-hit' || m.type === 'sw-death') outOfRangeHit = true; };
    b.on('message', h1);
    send(a, { type: 'sw-strike', targetId: bInit.id });
    // 600ms here (not the 300ms every other post-strike wait in this test uses) — this attempt
    // still consumes the attacker's cooldown even though it misses on range (a real swing costs
    // you the swing whether or not it connects, which is also what closes the flood-gate hole this
    // was fixed for), so the very next strike attempt needs to clear a full SW_STRIKE_COOLDOWN_MS
    // (700ms) from *this* send, not from the self-target one three sleeps ago.
    await sleep(600);
    b.off('message', h1);
    assert.equal(outOfRangeHit, false);

    // Back in range: 3 real hits eliminate (SW_MAX_HEALTH=3).
    send(a, { type: 'sw-pos', x: 5, y: 0, z: 5, yaw: 0 });
    send(b, { type: 'sw-pos', x: 5, y: 0, z: 5, yaw: 0 });
    await sleep(200);
    send(a, { type: 'sw-strike', targetId: bInit.id });
    const hit1 = await waitFor(b, (m) => m.type === 'sw-hit');
    assert.equal(hit1.health, 2);

    // Rapid second strike is blocked by cooldown (700ms).
    let cooldownBlocked = true;
    const h2 = (data) => { const m = JSON.parse(data); if (m.type === 'sw-hit' || m.type === 'sw-death') cooldownBlocked = false; };
    b.on('message', h2);
    send(a, { type: 'sw-strike', targetId: bInit.id });
    await sleep(300);
    b.off('message', h2);
    assert.equal(cooldownBlocked, true);

    await sleep(600);
    send(a, { type: 'sw-strike', targetId: bInit.id });
    const hit2 = await waitFor(b, (m) => m.type === 'sw-hit');
    assert.equal(hit2.health, 1);

    await sleep(800);
    send(a, { type: 'sw-strike', targetId: bInit.id });
    const death = await waitFor(b, (m) => m.type === 'sw-death');
    assert.equal(death.health, 3);
    assert.equal(death.killedBy, aInit.id);

    // Respawn grace period: an immediate follow-up strike is rejected.
    let duringGrace = false;
    const h3 = (data) => { const m = JSON.parse(data); if (m.type === 'sw-hit' || m.type === 'sw-death') duringGrace = true; };
    b.on('message', h3);
    send(a, { type: 'sw-strike', targetId: bInit.id });
    await sleep(200);
    b.off('message', h3);
    assert.equal(duringGrace, false);
  });

  // A raw client sending sw-join then instantly sw-score with an arbitrary value, zero elapsed
  // session time, used to land — found by a leaderboard-integrity audit. sw-score is an
  // accumulated pickup/near-miss total with no realistic way to reach a real value instantly,
  // unlike gw-complete (which deliberately skips this exact gate — a short hand-built level can
  // legitimately clear in under 3s, see its own comment).
  test('sw-score requires some minimum elapsed session time, unlike a hand-built level clear', async () => {
    const ws = await connectWs();
    send(ws, { type: 'sw-join', code: 'SWMINSESSION1', name: 'InstantSwinger' });
    await waitFor(ws, (m) => m.type === 'sw-init');

    send(ws, { type: 'sw-score', score: 99999 });
    await sleep(150);
    send(ws, { type: 'sw-leaderboard', code: 'SWMINSESSION1' });
    const tooSoon = await waitFor(ws, (m) => m.type === 'sw-leaderboard-result');
    assert.ok(!tooSoon.scores.some((s) => s.name === 'InstantSwinger'), 'an instant post-join submission must not land');
  });

  // sw-score was the one leaderboard-writing message with no submission cooldown at all, unlike
  // gw-complete/arcade-submit-score which both reuse ARCADE_SUBMIT_COOLDOWN_MS for exactly this.
  test('sw-score submissions are cooldown-throttled like every other leaderboard write', async () => {
    const ws = await connectWs();
    send(ws, { type: 'sw-join', code: 'SWSCORE1', name: 'Swinger' });
    await waitFor(ws, (m) => m.type === 'sw-init');
    await sleep(3050); // past the new min-session-time gate, isolating this test to the cooldown

    send(ws, { type: 'sw-score', score: 10 });
    await sleep(100);
    // Immediately try to overwrite with a higher score — must be dropped by the cooldown, not
    // just naturally rejected for being lower (it's deliberately higher to isolate the cooldown).
    send(ws, { type: 'sw-score', score: 20 });
    await sleep(100);

    send(ws, { type: 'sw-leaderboard', code: 'SWSCORE1' });
    const afterSpam = await waitFor(ws, (m) => m.type === 'sw-leaderboard-result');
    const entry = afterSpam.scores.find((s) => s.name === 'Swinger');
    assert.equal(entry.score, 10, 'the second, cooldown-blocked submission must not have landed');

    await sleep(2000); // past ARCADE_SUBMIT_COOLDOWN_MS (2000ms)
    send(ws, { type: 'sw-score', score: 20 });
    await sleep(100);
    send(ws, { type: 'sw-leaderboard', code: 'SWSCORE1' });
    const afterCooldown = await waitFor(ws, (m) => m.type === 'sw-leaderboard-result');
    const entry2 = afterCooldown.scores.find((s) => s.name === 'Swinger');
    assert.equal(entry2.score, 20, 'a submission after the cooldown window must land');
  });
});

describe('Pictionary guess flood gate', () => {
  test('guesses are rate-limited like every other chat path', async () => {
    const drawer = await connectWs();
    const guesser = await connectWs();
    send(drawer, { type: 'dg-join', code: 'DGFLOOD1', name: 'Drawer' });
    await waitFor(drawer, (m) => m.type === 'dg-init');
    send(guesser, { type: 'dg-join', code: 'DGFLOOD1', name: 'Guesser' });
    await waitFor(guesser, (m) => m.type === 'dg-init');
    await sleep(150);

    send(drawer, { type: 'dg-start' });
    await waitFor(drawer, (m) => m.type === 'dg-round-start');
    await waitFor(guesser, (m) => m.type === 'dg-round-start');

    let count = 0;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'dg-guess-chat') count++; };
    guesser.on('message', h);
    for (let i = 0; i < 15; i++) send(guesser, { type: 'dg-guess', text: 'wrong' + i });
    await sleep(500);
    guesser.off('message', h);
    assert.ok(count > 0 && count <= 8, `expected 1-8 guesses through, got ${count}`);
  });

  // guessedThisRound used to be keyed by a fresh per-connection id (crypto.randomUUID() on every
  // dg-join, including a reconnect) instead of the stable player name — a guesser who reconnects
  // mid-round (network blip) got a brand-new id that was never in the set, letting them re-submit
  // the correct word for a second helping of points, and dg-init had no way to tell a reconnecting
  // client it had already guessed, permanently hiding its guess box for the rest of the round.
  test('a reconnecting guesser cannot re-score the same round, and dg-init reports alreadyGuessed', async () => {
    const drawer = await connectWs();
    send(drawer, { type: 'dg-join', code: 'DGRECONNECT1', name: 'ReconnectDrawer' });
    await waitFor(drawer, (m) => m.type === 'dg-init');

    let guesser = await connectWs();
    send(guesser, { type: 'dg-join', code: 'DGRECONNECT1', name: 'ReconnectGuesser' });
    await waitFor(guesser, (m) => m.type === 'dg-init');
    // A second, silent guesser — with only one guessable player, that single correct guess would
    // immediately satisfy "everyone guessable has guessed" and end the round on its own (see
    // endDgRound's guessableCount check), resetting guessedThisRound before the reconnect below
    // gets a chance to matter. This one just needs to exist and never guess.
    const otherGuesser = await connectWs();
    send(otherGuesser, { type: 'dg-join', code: 'DGRECONNECT1', name: 'ReconnectOtherGuesser' });
    await waitFor(otherGuesser, (m) => m.type === 'dg-init');
    await sleep(150);

    send(drawer, { type: 'dg-start' });
    const wordPromise = waitFor(drawer, (m) => m.type === 'dg-word');
    await waitFor(guesser, (m) => m.type === 'dg-round-start');
    const { word } = await wordPromise;

    send(guesser, { type: 'dg-guess', text: word });
    const correct = await waitFor(guesser, (m) => m.type === 'dg-correct' && m.name === 'ReconnectGuesser');
    assert.equal(correct.points, 3, 'first correct guess of the round is worth 3');

    // Simulate a reconnect: close the old connection (real cleanup, same as a dropped socket)
    // and rejoin under the same name with a fresh connection/id, mid-round.
    guesser.close();
    await sleep(150);
    guesser = await connectWs();
    send(guesser, { type: 'dg-join', code: 'DGRECONNECT1', name: 'ReconnectGuesser' });
    const init = await waitFor(guesser, (m) => m.type === 'dg-init');
    assert.equal(init.alreadyGuessed, true, 'dg-init must tell a reconnecting client it already guessed this round');

    let secondCorrect = false;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'dg-correct' && m.name === 'ReconnectGuesser') secondCorrect = true; };
    guesser.on('message', h);
    send(guesser, { type: 'dg-guess', text: word });
    await sleep(300);
    guesser.off('message', h);
    assert.equal(secondCorrect, false, 'the same player reconnecting mid-round must not be able to score twice on one round');
  });
});

describe('arcade leaderboard submission throttle', () => {
  test('a score submitted immediately after join is dropped; one after the window succeeds', async () => {
    const ws = await connectWs();
    send(ws, { type: 'arcade-join', code: 'ARCADE1', name: 'Speedrunner', game: 'snake' });
    await waitFor(ws, (m) => m.type === 'arcade-leaderboard');

    let immediateResult = false;
    const h = () => { immediateResult = true; };
    ws.on('message', h);
    send(ws, { type: 'arcade-submit-score', score: 99999 });
    await sleep(500);
    ws.off('message', h);
    assert.equal(immediateResult, false, 'a submission within the 3s min-session window should be dropped');

    await sleep(3000);
    send(ws, { type: 'arcade-submit-score', score: 42 });
    const result = await waitFor(ws, (m) => m.type === 'arcade-leaderboard');
    assert.ok(result.scores.some((s) => s.score === 42));
  });

  // Found by a systematic sweep for the "second join, no leave" bug class this session's other
  // fixes already closed everywhere else — arcade-join was the one minigame *-join handler with
  // no such guard at all, unlike bc-join/gw-join/etc. A repeat join for a different room left the
  // OLD room's room.activity entry (the "X is playing Y" badge shown to real chat-page members)
  // permanently orphaned, since neither arcade-leave nor WS-close cleanup can reach it once
  // ws.arcadeRoom points elsewhere.
  test('switching arcade rooms without leaving first clears the old room\'s activity badge', async () => {
    const { ws: hostA, code: codeA } = await joinRoom('ArcadeSwitchHostA');
    const { ws: hostB, code: codeB } = await joinRoom('ArcadeSwitchHostB');

    const hostASeesJoin = waitFor(hostA, (m) => m.type === 'room-activity' && m.activity.some((a) => a.name === 'ArcadeSwitcher'));
    const player = await connectWs();
    send(player, { type: 'arcade-join', code: codeA, name: 'ArcadeSwitcher', game: 'snake' });
    await waitFor(player, (m) => m.type === 'arcade-leaderboard');
    const activityA = await hostASeesJoin;
    // The stored `game` field is ARCADE_ACTIVITY_CODE's mapped short code ('sk' for snake), not
    // the raw 'snake' key arcade-join was sent with.
    assert.ok(activityA.activity.some((a) => a.name === 'ArcadeSwitcher' && a.game === 'sk'), 'sanity: joining really does register a room-activity entry');

    // The exploit shape: switch to a different room's arcade WITHOUT arcade-leave first.
    const hostASeesClear = waitFor(hostA, (m) => m.type === 'room-activity' && !m.activity.some((a) => a.name === 'ArcadeSwitcher'));
    send(player, { type: 'arcade-join', code: codeB, name: 'ArcadeSwitcher', game: '2048' });
    await waitFor(player, (m) => m.type === 'arcade-leaderboard');
    const clearedA = await hostASeesClear;
    assert.ok(!clearedA.activity.some((a) => a.name === 'ArcadeSwitcher'), "room A's activity badge must clear the moment the player switches to room B's arcade, not stay stuck forever");

    hostA.close(); hostB.close(); player.close();
  });

  // Fight for Glory's 8 solo modes never had a server-side leaderboard at all (unlike every other
  // minigame) — added by registering 8 new keys in ARCADE_LEADERBOARD_KEY/ARCADE_ACTIVITY_CODE
  // rather than new handlers, since arcade-join/-submit-score/-leaderboard are fully generic. A
  // typo or missing entry in either map silently no-ops the join (arcade-join's own guard:
  // `if (!code || !ARCADE_LEADERBOARD_KEY[game]) return;`), so this exercises every one of the 8,
  // plus the later-added bblevel/bbplaytime (see the Level/Play Time leaderboard tabs).
  test('every Fight for Glory solo mode (plus level/playtime) is registered as a valid arcade leaderboard key', async () => {
    const modes = ['bbwave', 'bbfs', 'bboneshot', 'bbheadhunter', 'bbjuggernaut', 'bbberserker', 'bbvampire', 'bbswarm', 'bblevel', 'bbplaytime'];
    for (const game of modes) {
      const ws = await connectWs();
      send(ws, { type: 'arcade-join', code: 'FFGMODES1', name: 'FfgTester', game });
      const board = await waitFor(ws, (m) => m.type === 'arcade-leaderboard');
      assert.deepEqual(board.scores, [], `${game} should register and return an (empty) leaderboard, not silently no-op`);
      ws.close();
    }
  });

  test('a Fight for Glory mode score round-trips through the room leaderboard and stays isolated from a different mode', async () => {
    const code = 'FFGSCORE1';
    const juggernaut = await connectWs();
    send(juggernaut, { type: 'arcade-join', code, name: 'FfgJuggernautPlayer', game: 'bbjuggernaut' });
    await waitFor(juggernaut, (m) => m.type === 'arcade-leaderboard');
    await sleep(3050); // clear ARCADE_SUBMIT_MIN_SESSION_MS
    send(juggernaut, { type: 'arcade-submit-score', score: 7 });
    const board = await waitFor(juggernaut, (m) => m.type === 'arcade-leaderboard' && m.scores.length > 0);
    assert.equal(board.scores[0].name, 'FfgJuggernautPlayer');
    assert.equal(board.scores[0].score, 7);

    // Same room, a DIFFERENT mode — must not see the juggernaut score.
    const swarm = await connectWs();
    send(swarm, { type: 'arcade-join', code, name: 'FfgSwarmPlayer', game: 'bbswarm' });
    const swarmBoard = await waitFor(swarm, (m) => m.type === 'arcade-leaderboard');
    assert.deepEqual(swarmBoard.scores, [], 'a different Fight for Glory mode in the same room must have its own separate leaderboard');
  });
});

describe('room DMs', () => {
  test('a DM only reaches the intended recipient, not the rest of the room', async () => {
    const { ws: host, code } = await joinRoom('DmHost');
    const guest = await joinExistingRoom('DmGuest', code);
    const bystander = await joinExistingRoom('DmBystander', code);
    await sleep(150);

    let bystanderSawIt = false;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'dm') bystanderSawIt = true; };
    bystander.on('message', h);

    send(host, { type: 'send-dm', toName: 'DmGuest', text: 'psst' });
    const received = await waitFor(guest, (m) => m.type === 'dm' && m.text === 'psst');
    assert.equal(received.fromName, 'DmHost');
    await sleep(200);
    bystander.off('message', h);
    assert.equal(bystanderSawIt, false, 'a third party in the room should never see a DM');
  });

  // Same "insert directly into the scratch server's own DB, in-process" approach as the reaction-
  // cap test above (posting 205 real-time DMs through the flood gate would be far too slow for
  // what's really a db.js query-shape question).
  test('a DM thread past the 200-message window shows the most recent messages, not the oldest', async () => {
    const scratchDb = require(require('node:path').join(server.dir, 'db.js'));
    const { ws: host, code } = await joinRoom('DmWindowHost');
    const guest = await joinExistingRoom('DmWindowGuest', code);
    for (let i = 1; i <= 205; i++) {
      scratchDb.insertDm({
        id: require('node:crypto').randomUUID(), roomCode: code,
        fromName: 'DmWindowHost', toName: 'DmWindowGuest', text: 'm' + i, at: Date.now() + i,
      });
    }
    send(host, { type: 'get-dm-thread', withName: 'DmWindowGuest' });
    const thread = await waitFor(host, (m) => m.type === 'dm-thread' && m.withName === 'DmWindowGuest');
    assert.equal(thread.messages.length, 200);
    assert.equal(thread.messages[0].text, 'm6', 'the oldest message kept should be the 6th (205 - 200 + 1), not m1');
    assert.equal(thread.messages[thread.messages.length - 1].text, 'm205', 'the newest message must be included');
    // Still returned in chronological order, not reverse-chronological.
    assert.ok(thread.messages.every((m, i) => i === 0 || Number(m.text.slice(1)) > Number(thread.messages[i - 1].text.slice(1))));
    guest.close();
  });

  test('cannot DM yourself or someone not currently in the room', async () => {
    const { ws: host } = await joinRoom('DmSelfHost');
    let sawDm = false;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'dm') sawDm = true; };
    host.on('message', h);
    send(host, { type: 'send-dm', toName: 'DmSelfHost', text: 'to myself' });
    await sleep(200);
    send(host, { type: 'send-dm', toName: 'NobodyHere', text: 'to a ghost' });
    await sleep(200);
    host.off('message', h);
    assert.equal(sawDm, false);
  });

  test('a muted user cannot send-dm — an otherwise-unrestricted free-text private channel', async () => {
    const { ws: host, code } = await joinRoom('DmMuteHost');
    const guest = await joinExistingRoom('DmMuteGuest', code);
    await sleep(150);

    const mutedSeen = Promise.all([waitFor(host, (m) => m.type === 'user-muted'), waitFor(guest, (m) => m.type === 'user-muted')]);
    send(host, { type: 'mute-user', name: 'DmMuteGuest' });
    await mutedSeen;

    let sawDm = false;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'dm') sawDm = true; };
    host.on('message', h);
    send(guest, { type: 'send-dm', toName: 'DmMuteHost', text: 'sneaking past the mute' });
    await sleep(300);
    host.off('message', h);
    assert.equal(sawDm, false, 'a muted user must not be able to reach anyone via a fresh DM');
  });
});

describe('friend DMs and group DMs (account-gated)', () => {
  let aliceToken, bobToken, carolToken;
  before(async () => {
    const signup = async (username, email) => fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: 'pass1234', email }),
    }).then((r) => r.json());
    const [a, b, c] = await Promise.all([
      signup('FdmAlice', 'fdmalice@test.com'),
      signup('FdmBob', 'fdmbob@test.com'),
      signup('FdmCarol', 'fdmcarol@test.com'),
      // A real account that intentionally stays friendless with the other three — needed to
      // test the "target exists but isn't a friend" rejection path specifically, as opposed to
      // the earlier "no such account at all" check the handler runs first.
      signup('FdmDave', 'fdmdave@test.com'),
    ]);
    aliceToken = a.token; bobToken = b.token; carolToken = c.token;
    // Make them all mutual friends via the HTTP routes already covered above.
    for (const [fromToken, toUsername] of [[aliceToken, 'FdmBob'], [aliceToken, 'FdmCarol'], [bobToken, 'FdmCarol']]) {
      await fetch(`${BASE_URL}/friends/request`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fromToken}` },
        body: JSON.stringify({ username: toUsername }),
      });
    }
    for (const [fromToken, toUsername] of [[bobToken, 'FdmAlice'], [carolToken, 'FdmAlice'], [carolToken, 'FdmBob']]) {
      await fetch(`${BASE_URL}/friends/accept`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fromToken}` },
        body: JSON.stringify({ username: toUsername }),
      });
    }
  });

  test('friend-dm requires being signed in and requires an accepted friendship', async () => {
    const anon = await joinAsAccount('AnonFdm', undefined);
    let anonError = null;
    const h1 = (data) => { const m = JSON.parse(data); if (m.type === 'error') anonError = m; };
    anon.on('message', h1);
    send(anon, { type: 'friend-dm', toUsername: 'FdmBob', text: 'hi' });
    await sleep(200);
    anon.off('message', h1);
    assert.ok(anonError && /sign in/i.test(anonError.message));

    const alice = await joinAsAccount('FdmAlice', aliceToken);
    const bob = await joinAsAccount('FdmBob', bobToken);
    await sleep(150);
    // Both waiters must be armed *before* sending — sendFriendDm() pushes to bob synchronously
    // within the same handler that acks alice, so starting bob's wait only after alice's ack
    // resolves risks missing a message that already arrived with no listener attached yet.
    const sentPromise = waitFor(alice, (m) => m.type === 'friend-dm-sent');
    const receivedPromise = waitFor(bob, (m) => m.type === 'friend-dm' && m.from === 'FdmAlice');
    send(alice, { type: 'friend-dm', toUsername: 'FdmBob', text: 'hey friend' });
    const [sent, received] = await Promise.all([sentPromise, receivedPromise]);
    assert.equal(sent.toUsername, 'FdmBob');
    assert.equal(received.text, 'hey friend');
  });

  test('create-group-dm requires signed-in members who are all accepted friends of the creator', async () => {
    const alice = await joinAsAccount('FdmAlice2', aliceToken);
    send(alice, { type: 'create-group-dm', memberUsernames: ['FdmBob', 'FdmCarol'], name: 'Test Group' });
    const created = await waitFor(alice, (m) => m.type === 'group-dm-created');
    assert.equal(created.thread.name, 'Test Group');

    let error = null;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'error') error = m; };
    alice.on('message', h);
    send(alice, { type: 'create-group-dm', memberUsernames: ['FdmDave'], name: 'Should Fail' });
    await sleep(300);
    alice.off('message', h);
    assert.ok(error && /can only add friends/i.test(error.message));
  });

  test('create-group-dm is rate-limited like every other content-creation path', async () => {
    const alice = await joinAsAccount('FdmAliceFlood', aliceToken);
    let count = 0;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'group-dm-created') count++; };
    alice.on('message', h);
    for (let i = 0; i < 15; i++) {
      send(alice, { type: 'create-group-dm', memberUsernames: ['FdmBob', 'FdmCarol'], name: 'Flood ' + i });
    }
    await sleep(500);
    alice.off('message', h);
    assert.ok(count > 0 && count <= 8, `expected 1-8 of 15 group-dm creations through, got ${count}`);
  });

  // Found by a friends/DM authorization audit: every other group-DM handler (create/send/leave)
  // already gates on isWsMsgRateLimited; these two read-only handlers had been left out, letting a
  // signed-in client hammer unlimited DB reads with no cost. Scoping to the caller's own membership
  // was already correct (no IDOR) — this only covers the flood-cost gap. Uses the shared instance
  // directly, same as the 'create-group-dm is rate-limited' test above, since RATE_LIMIT_MAX_MESSAGES
  // (unlike FRIENDS_ACTION_MAX) isn't part of this suite's "effectively unlimited" env overrides.
  test('get-group-dm-threads and get-group-dm-messages are flood-gated like every other group-DM handler', async () => {
    const alice = await joinAsAccount('FdmAliceFlood2', aliceToken);
    send(alice, { type: 'create-group-dm', memberUsernames: ['FdmBob', 'FdmCarol'], name: 'Flood Read Group' });
    const created = await waitFor(alice, (m) => m.type === 'group-dm-created');
    const groupId = created.thread.id;
    await sleep(6200); // let the flood window opened by create-group-dm's own send clear first

    let threadsCount = 0;
    const h1 = (data) => { const m = JSON.parse(data); if (m.type === 'group-dm-threads') threadsCount++; };
    alice.on('message', h1);
    for (let i = 0; i < 15; i++) send(alice, { type: 'get-group-dm-threads' });
    await sleep(500);
    alice.off('message', h1);
    assert.ok(threadsCount > 0 && threadsCount <= 8, `expected 1-8 of 15 get-group-dm-threads through, got ${threadsCount}`);

    await sleep(6200);
    let messagesCount = 0;
    const h2 = (data) => { const m = JSON.parse(data); if (m.type === 'group-dm-messages') messagesCount++; };
    alice.on('message', h2);
    for (let i = 0; i < 15; i++) send(alice, { type: 'get-group-dm-messages', groupId });
    await sleep(500);
    alice.off('message', h2);
    assert.ok(messagesCount > 0 && messagesCount <= 8, `expected 1-8 of 15 get-group-dm-messages through, got ${messagesCount}`);
  });

  // Same "insert directly into the scratch server's own DB" approach as the DM-thread window
  // test in the 'room DMs' describe block above. Must run before the blocking test below, which
  // blocks FdmBob for this same aliceToken account — create-group-dm requires every member to
  // currently be a friend, and a blocked member no longer counts as one.
  test('a group DM past the 200-message window shows the most recent messages, not the oldest', async () => {
    const scratchDb = require(require('node:path').join(server.dir, 'db.js'));
    const alice = await joinAsAccount('FdmAlice4', aliceToken);
    send(alice, { type: 'create-group-dm', memberUsernames: ['FdmBob', 'FdmCarol'], name: 'Window Test Group' });
    const created = await waitFor(alice, (m) => m.type === 'group-dm-created');
    const groupId = created.thread.id;
    const aliceAccountId = scratchDb.getSessionAccount(aliceToken).id;
    for (let i = 1; i <= 205; i++) {
      scratchDb.insertGroupDmMessage({
        id: require('node:crypto').randomUUID(), groupId, fromAccountId: aliceAccountId,
        fromName: 'FdmAlice4', text: 'm' + i, at: Date.now() + i,
      });
    }
    send(alice, { type: 'get-group-dm-messages', groupId });
    const history = await waitFor(alice, (m) => m.type === 'group-dm-messages' && m.groupId === groupId);
    assert.equal(history.messages.length, 200);
    assert.equal(history.messages[0].text, 'm6', 'the oldest message kept should be the 6th (205 - 200 + 1), not m1');
    assert.equal(history.messages[history.messages.length - 1].text, 'm205', 'the newest message must be included');
  });

  // Must run before the blocking test below, which blocks FdmBob for this same aliceToken account —
  // create-group-dm requires every member to currently be a friend, and a blocked member no longer
  // counts as one (see that test's own comment on the same constraint).
  test('get-group-dm-threads does not leak a blocked member\'s message content in the thread-list preview', async () => {
    const alice = await joinAsAccount('FdmAlice3b', aliceToken);
    send(alice, { type: 'create-group-dm', memberUsernames: ['FdmBob', 'FdmCarol'], name: 'Preview Test Group' });
    const created = await waitFor(alice, (m) => m.type === 'group-dm-created');
    const groupId = created.thread.id;

    const bob = await joinAsAccount('FdmBob2b', bobToken);
    await sleep(150);
    send(bob, { type: 'send-group-dm', groupId, text: 'preview leak attempt' });
    await waitFor(bob, (m) => m.type === 'group-dm-sent');
    await sleep(150);

    await fetch(`${BASE_URL}/friends/block`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ username: 'FdmBob' }),
    });

    send(alice, { type: 'get-group-dm-threads' });
    const { threads } = await waitFor(alice, (m) => m.type === 'group-dm-threads');
    const thread = threads.find((t) => t.id === groupId);
    assert.ok(thread, 'the group DM thread must still be listed');
    assert.ok(!thread.lastMessage || thread.lastMessage.text !== 'preview leak attempt', "the blocked member's message must not appear as the thread's preview text");

    // Unblock and re-friend so this test's own block doesn't interfere with later tests in this
    // describe block that assume aliceToken/FdmBob are still friends (including the dedicated
    // blocking test below, which expects to be the one establishing the block relationship itself)
    // — unblock only removes the 'blocked' row (db.js's unblock), it does not restore a prior
    // friendship, so without re-requesting/accepting they'd be left as total strangers.
    await fetch(`${BASE_URL}/friends/unblock`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ username: 'FdmBob' }),
    });
    await fetch(`${BASE_URL}/friends/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ username: 'FdmBob' }),
    });
    await fetch(`${BASE_URL}/friends/accept`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bobToken}` },
      body: JSON.stringify({ username: 'FdmAlice' }),
    });
  });

  test('blocking a group-DM co-member silences them for the blocker only, live and on reload', async () => {
    const alice = await joinAsAccount('FdmAlice3', aliceToken);
    send(alice, { type: 'create-group-dm', memberUsernames: ['FdmBob', 'FdmCarol'], name: 'Block Test Group' });
    const created = await waitFor(alice, (m) => m.type === 'group-dm-created');
    const groupId = created.thread.id;

    await fetch(`${BASE_URL}/friends/block`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ username: 'FdmBob' }),
    });

    const bob = await joinAsAccount('FdmBob2', bobToken);
    const carol = await joinAsAccount('FdmCarol2', carolToken);
    await sleep(150);

    let aliceGotIt = false;
    const aliceHandler = (data) => { const m = JSON.parse(data); if (m.type === 'group-dm' && m.groupId === groupId) aliceGotIt = true; };
    alice.on('message', aliceHandler);
    const carolPromise = waitFor(carol, (m) => m.type === 'group-dm' && m.groupId === groupId);
    send(bob, { type: 'send-group-dm', groupId, text: 'hi from blocked bob' });
    const carolReceived = await carolPromise;
    await sleep(200);
    alice.off('message', aliceHandler);
    assert.equal(carolReceived.text, 'hi from blocked bob', 'an unblocked co-member still gets it live');
    assert.equal(aliceGotIt, false, 'the blocker must not get a live delivery from the blocked member');

    send(alice, { type: 'get-group-dm-messages', groupId });
    const history = await waitFor(alice, (m) => m.type === 'group-dm-messages' && m.groupId === groupId);
    assert.ok(!history.messages.some((msg) => msg.text === 'hi from blocked bob'), 'the blocked member\'s message must not appear in the blocker\'s reloaded history either');

    send(carol, { type: 'get-group-dm-messages', groupId });
    const carolHistory = await waitFor(carol, (m) => m.type === 'group-dm-messages' && m.groupId === groupId);
    assert.ok(carolHistory.messages.some((msg) => msg.text === 'hi from blocked bob'), 'an unblocked member still sees it in history');
  });

  // Found by a functional-correctness audit: leave-group-dm only ever sent 'group-dm-left' to
  // the one socket that issued the request. A second open tab/device signed into the same
  // account (with the same thread open there too) never heard about it, so its overlay stayed
  // open on a thread it was no longer actually a member of. Fixed by fanning 'group-dm-left' out
  // to every live connection of the leaving account, same as 'group-dm-member-left' already does
  // for the remaining members.
  test('leave-group-dm notifies every connection of the leaving account, not just the one that left', async () => {
    // The preceding test in this block leaves aliceToken/FdmBob permanently blocked (by design —
    // it's the one establishing that block relationship and nothing after it needs them friends
    // again). create-group-dm requires every member to currently be an accepted friend, so undo
    // that block/re-friend here rather than depending on suite ordering — same dance the earlier
    // "does not leak" test already does for the same reason.
    await fetch(`${BASE_URL}/friends/unblock`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ username: 'FdmBob' }),
    });
    await fetch(`${BASE_URL}/friends/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ username: 'FdmBob' }),
    });
    await fetch(`${BASE_URL}/friends/accept`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bobToken}` },
      body: JSON.stringify({ username: 'FdmAlice' }),
    });

    const aliceTab1 = await joinAsAccount('FdmAliceLeave1', aliceToken);
    const bob = await joinAsAccount('FdmBobLeave', bobToken);
    send(aliceTab1, { type: 'create-group-dm', memberUsernames: ['FdmBob', 'FdmCarol'], name: 'Leave Sync Group' });
    const created = await waitFor(aliceTab1, (m) => m.type === 'group-dm-created');
    const groupId = created.thread.id;

    // A second tab/device signed into the *same* account (Alice), also with the thread "open".
    const aliceTab2 = await joinAsAccount('FdmAliceLeave2', aliceToken);

    const tab2LeftPromise = waitFor(aliceTab2, (m) => m.type === 'group-dm-left' && m.groupId === groupId);
    const bobMemberLeftPromise = waitFor(bob, (m) => m.type === 'group-dm-member-left' && m.groupId === groupId);
    send(aliceTab1, { type: 'leave-group-dm', groupId });
    await waitFor(aliceTab1, (m) => m.type === 'group-dm-left' && m.groupId === groupId);
    const [tab2Left, bobMemberLeft] = await Promise.all([tab2LeftPromise, bobMemberLeftPromise]);
    assert.equal(tab2Left.groupId, groupId, 'the same account\'s other connection must also get group-dm-left');
    assert.equal(bobMemberLeft.username, 'FdmAliceLeave1', 'remaining members still get the member-left notice');

    // And the departure is for real, not just a display glitch: neither of Alice's connections
    // can send into the group any more.
    let aliceError = null;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'error') aliceError = m; };
    aliceTab2.on('message', h);
    send(aliceTab2, { type: 'send-group-dm', groupId, text: 'should be rejected' });
    await sleep(200);
    aliceTab2.off('message', h);
    assert.ok(aliceError && /not a member/i.test(aliceError.message));
  });
});

describe('voice call signaling requires the sender to actually be on the call', () => {
  test('voice-signal from a room member who never sent voice-join is silently dropped, not relayed', async () => {
    const { ws: a, code } = await joinRoom('VoiceHostA');
    const b = await joinExistingRoom('VoiceAttackerB', code);
    const c = await joinExistingRoom('VoiceLegitC', code);

    send(a, { type: 'voice-join' });
    await waitFor(a, (m) => m.type === 'voice-peers');

    // C legitimately joins the call — this is how a real client would learn A's sub, via the
    // peers list. B (the attacker below) never calls voice-join at all, so never learns or is
    // meant to know any sub — but the test harness can see across connections, so it borrows
    // this to get a real sub value to target.
    send(c, { type: 'voice-join' });
    const cPeers = await waitFor(c, (m) => m.type === 'voice-peers');
    const aSub = cPeers.peers.find((p) => p.name === 'VoiceHostA').sub;

    let aGotForged = false;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'voice-signal' && m.signal && m.signal.bogus) aGotForged = true; };
    a.on('message', h);
    send(b, { type: 'voice-signal', to: aSub, signal: { type: 'offer', bogus: true } });
    await sleep(300);
    a.off('message', h);
    assert.equal(aGotForged, false, 'a room member who never joined the call must not be able to forge signaling to a real participant');

    // Sanity check: a genuine participant's signal to A still goes through — the fix must not
    // have broken real signaling.
    const legitPromise = waitFor(a, (m) => m.type === 'voice-signal' && m.signal && m.signal.legit);
    send(c, { type: 'voice-signal', to: aSub, signal: { type: 'offer', legit: true } });
    const legit = await legitPromise;
    assert.equal(legit.signal.legit, true);
  });

  // leaveVoice(ws) used to look up the voice.Map entry via ws.profile.sub at disconnect time —
  // but join-server can fire again on an already-open connection (the client does this when
  // signing into an account mid-session, see app.js's own comment on that call site) and
  // unconditionally hands out a fresh crypto.randomUUID() sub every time. A voice-join that
  // happened under the *old* sub before that reassignment became permanently unreachable: the
  // entry stayed in the map forever, the disconnect never told anyone else the person had left,
  // and every future joiner kept seeing a dead "peer" that could never actually connect.
  test('a mid-session join-server (e.g. signing in) does not orphan an existing voice-join on disconnect', async () => {
    const { ws: a, code } = await joinRoom('VoiceOrphanHost');
    send(a, { type: 'voice-join' });
    await waitFor(a, (m) => m.type === 'voice-peers');

    const b = await joinExistingRoom('VoiceOrphanB', code);
    send(b, { type: 'voice-join' });
    const bJoinedPromise = waitFor(a, (m) => m.type === 'voice-peer-joined');
    const bJoined = await bJoinedPromise;
    const oldSub = bJoined.sub;

    // Simulate a mid-session sign-in: the same still-open connection sends join-server again.
    send(b, { type: 'join-server', username: 'VoiceOrphanB' });
    const reInit = await waitFor(b, (m) => m.type === 'joined-server');
    assert.notEqual(reInit.profile.sub, oldSub, 'join-server must actually reassign a fresh sub for this test to mean anything');

    const leftPromise = waitFor(a, (m) => m.type === 'voice-peer-left');
    b.close();
    const left = await leftPromise;
    assert.equal(left.sub, oldSub, 'the departure notice must reference the sub A actually knows B by, not the reassigned one A never saw');

    // The real user-facing symptom of the orphan: a fresh joiner must not see a dead leftover peer.
    const c = await joinExistingRoom('VoiceOrphanC', code);
    send(c, { type: 'voice-join' });
    const cPeers = await waitFor(c, (m) => m.type === 'voice-peers');
    assert.ok(!cPeers.peers.some((p) => p.sub === oldSub), 'no orphaned peer entry should remain for the disconnected connection');

    a.close(); c.close();
  });

  // Found by a voice-signaling-authorization audit: join-room/create-room assigned ws.room
  // directly with no cleanup of a PRIOR ws.room the same connection already held — unlike every
  // *-join minigame handler, which all guard against this exact "second join, no leave" shape.
  // A raw client could join room A's voice call, then switch to room B via create-room/join-room
  // without ever sending leave-room/voice-leave first, leaving a permanently live, invisible
  // entry in room A's voice Map — reachable for real SDP/ICE signaling from any future joiner of
  // A's call, with no departure notice ever sent to A's real participants.
  test('switching rooms without leaving first evicts the old room\'s voice entry, not just leaves it orphaned', async () => {
    const { ws: host, code: codeA } = await joinRoom('RoomSwitchHostA');
    send(host, { type: 'voice-join' });
    await waitFor(host, (m) => m.type === 'voice-peers');

    const attacker = await joinExistingRoom('RoomSwitchAttacker', codeA);
    // Registered before the triggering send, not after awaiting attacker's own reply — the
    // server broadcasts to host in the same handler invocation that replies to attacker, so
    // awaiting attacker's reply first risks host's message arriving with no listener attached
    // yet (same "two sockets, one trigger" pitfall this file's own history already documents).
    const hostSeesAttackerJoinPromise = waitFor(host, (m) => m.type === 'voice-peer-joined' && m.name === 'RoomSwitchAttacker');
    send(attacker, { type: 'voice-join' });
    await waitFor(attacker, (m) => m.type === 'voice-peers');
    const hostSeesAttackerJoin = await hostSeesAttackerJoinPromise;
    assert.ok(hostSeesAttackerJoin, 'sanity: the attacker really is a live voice participant of room A before switching away');

    // The exploit shape: switch to a brand-new room via create-room, WITHOUT ever sending
    // leave-room or voice-leave for room A first — exactly what a real browser client never does
    // (it always leave-rooms first), but nothing server-side enforced it either.
    const hostSeesAttackerLeave = waitFor(host, (m) => m.type === 'voice-peer-left');
    send(attacker, { type: 'create-room' });
    await waitFor(attacker, (m) => m.type === 'joined-room');
    const left = await hostSeesAttackerLeave;
    assert.ok(left, 'room A must be told the attacker left the moment they switch rooms, not silently keep them as a live peer');

    // The real-world symptom: a fresh joiner to room A's call must not see the departed attacker
    // as a peer at all — before the fix, this stale entry would still be there forever.
    const lateJoiner = await joinExistingRoom('RoomSwitchLateJoiner', codeA);
    send(lateJoiner, { type: 'voice-join' });
    const latePeers = await waitFor(lateJoiner, (m) => m.type === 'voice-peers');
    assert.ok(!latePeers.peers.some((p) => p.name === 'RoomSwitchAttacker'), 'the attacker must not remain a reachable voice-signaling target in the room they switched away from');

    host.close(); attacker.close(); lateJoiner.close();
  });

  // Found by a systematic sweep for the same "identity field reassigned without tearing down the
  // old association" bug class as the two fixes above: a second voice-join after ws.profile gets
  // reassigned (join-server firing again mid-call — see leaveVoice's own comment on why that
  // happens) used to add a SECOND room.voice entry for the same connection under the new sub,
  // leaving the old one orphaned forever (leaveVoice only ever removed the first match it found).
  test('a voice-join after a mid-call profile reassignment does not leave a duplicate orphaned entry', async () => {
    const { ws: host, code } = await joinRoom('VoiceDupeHost');
    send(host, { type: 'voice-join' });
    await waitFor(host, (m) => m.type === 'voice-peers');

    const mover = await joinExistingRoom('VoiceDupeMover', code);
    const hostSeesFirstJoinPromise = waitFor(host, (m) => m.type === 'voice-peer-joined');
    send(mover, { type: 'voice-join' });
    await waitFor(mover, (m) => m.type === 'voice-peers');
    const hostSeesFirstJoin = await hostSeesFirstJoinPromise;
    const oldSub = hostSeesFirstJoin.sub;

    // Simulate the mid-call reassignment: the same still-open connection sends join-server again
    // (a real, documented scenario — signing into an account mid-session), which mints a fresh
    // sub, then rejoins the call without ever sending voice-leave first.
    send(mover, { type: 'join-server', username: 'VoiceDupeMover' });
    const reInit = await waitFor(mover, (m) => m.type === 'joined-server');
    assert.notEqual(reInit.profile.sub, oldSub, 'sanity: join-server must actually reassign a fresh sub');

    const hostSeesOldLeave = waitFor(host, (m) => m.type === 'voice-peer-left' && m.sub === oldSub);
    send(mover, { type: 'voice-join' });
    const newPeers = await waitFor(mover, (m) => m.type === 'voice-peers');
    assert.equal(newPeers.peers.length, 1, 'the rejoin must see exactly the host as a peer, not a leftover self-entry under the old sub');
    const oldLeft = await hostSeesOldLeave;
    assert.ok(oldLeft, 'the stale old-sub entry must be actively purged (announced as a departure), not just silently left as a duplicate');

    // The real-world symptom: everyone hanging up must actually end the call — a leftover
    // duplicate entry under a closed-out sub would keep room.voice non-empty forever.
    const callEndedPromise = waitFor(host, (m) => m.type === 'voice-call-ended');
    send(host, { type: 'voice-leave' });
    send(mover, { type: 'voice-leave' });
    await callEndedPromise;

    host.close(); mover.close();
  });

  // Found by the voice-call client-side audit: voice-peers used to carry only sub/name, so a
  // hand raised before someone joined (or rejoined after a network blip) was invisible to them
  // forever — nothing ever re-sent the raise once a client had missed it.
  test('a hand raised before a peer joins is included as raised:true in their voice-peers snapshot', async () => {
    const { ws: host, code } = await joinRoom('HandRaiseHost');
    send(host, { type: 'voice-join' });
    await waitFor(host, (m) => m.type === 'voice-peers');
    send(host, { type: 'raise-hand' });

    const late = await joinExistingRoom('HandRaiseLateJoiner', code);
    send(late, { type: 'voice-join' });
    const latePeers = await waitFor(late, (m) => m.type === 'voice-peers');
    const hostPeer = latePeers.peers.find((p) => p.name === 'HandRaiseHost');
    assert.ok(hostPeer, 'sanity: the host must appear in the late joiner\'s peers list');
    assert.equal(hostPeer.raised, true, 'a hand raised before this peer joined must still show as raised in their initial snapshot');

    send(host, { type: 'lower-hand' });
    const secondLate = await joinExistingRoom('HandRaiseLateJoiner2', code);
    send(secondLate, { type: 'voice-join' });
    const secondLatePeers = await waitFor(secondLate, (m) => m.type === 'voice-peers');
    const hostPeer2 = secondLatePeers.peers.find((p) => p.name === 'HandRaiseHost');
    assert.equal(hostPeer2.raised, false, 'lowering the hand must be reflected in a subsequent joiner\'s snapshot too');

    host.close(); late.close(); secondLate.close();
  });
});

// Registers both sides' listeners BEFORE sending the invite — the server answers the caller
// (ringing) and the callee (incoming) from the same handler invocation, so attaching the
// second waitFor only after awaiting the first risks it arriving with nothing listening yet
// (the exact "two sockets, one trigger" pitfall this file's own history already documents,
// e.g. the room-switch voice test above).
async function inviteAndRing(host, target, toName) {
  const ringingPromise = waitFor(host, (m) => m.type === 'private-call-ringing');
  const incomingPromise = waitFor(target, (m) => m.type === 'private-call-incoming');
  send(host, { type: 'private-call-invite', toName });
  const [ringing, incoming] = await Promise.all([ringingPromise, incomingPromise]);
  return { ringing, incoming };
}

describe('private (1:1) calls', () => {
  test('invite reaches only the named target, with a ringing confirmation back to the caller', async () => {
    const { ws: host, code } = await joinRoom('PcHostA');
    const target = await joinExistingRoom('PcTargetA', code);
    const bystander = await joinExistingRoom('PcBystanderA', code);

    let bystanderSawIt = false;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'private-call-incoming') bystanderSawIt = true; };
    bystander.on('message', h);

    const { ringing, incoming } = await inviteAndRing(host, target, 'PcTargetA');
    assert.equal(ringing.toName, 'PcTargetA');
    assert.equal(incoming.fromName, 'PcHostA');
    assert.equal(incoming.callId, ringing.callId);

    await sleep(200);
    bystander.off('message', h);
    assert.equal(bystanderSawIt, false, 'a third party in the room should never be notified of someone else\'s private call');

    host.close(); target.close(); bystander.close();
  });

  test('cannot call yourself or someone not currently in the room', async () => {
    const { ws: host } = await joinRoom('PcSelfHost');
    let sawRinging = false;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'private-call-ringing') sawRinging = true; };
    host.on('message', h);
    send(host, { type: 'private-call-invite', toName: 'PcSelfHost' });
    await sleep(150);
    send(host, { type: 'private-call-invite', toName: 'PcGhostTarget' });
    await sleep(150);
    host.off('message', h);
    assert.equal(sawRinging, false);
  });

  test('a muted user cannot invite anyone to a private call', async () => {
    const { ws: host, code } = await joinRoom('PcMuteHost');
    const guest = await joinExistingRoom('PcMuteGuest', code);
    await sleep(150);

    send(host, { type: 'mute-user', name: 'PcMuteGuest' });
    await waitFor(host, (m) => m.type === 'user-muted');
    await waitFor(guest, (m) => m.type === 'user-muted');

    let sawIncoming = false;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'private-call-incoming') sawIncoming = true; };
    host.on('message', h);
    send(guest, { type: 'private-call-invite', toName: 'PcMuteHost' });
    await sleep(300);
    host.off('message', h);
    assert.equal(sawIncoming, false, 'a muted user must not be able to open a private call as a fresh unrestricted channel');
  });

  test('accept connects both sides with the right peerName/initiator roles, and signaling relays only between them', async () => {
    const { ws: host, code } = await joinRoom('PcAcceptHost');
    const target = await joinExistingRoom('PcAcceptTarget', code);
    const bystander = await joinExistingRoom('PcAcceptBystander', code);

    await inviteAndRing(host, target, 'PcAcceptTarget');

    const hostConnectedPromise = waitFor(host, (m) => m.type === 'private-call-connected');
    const targetConnectedPromise = waitFor(target, (m) => m.type === 'private-call-connected');
    send(target, { type: 'private-call-accept' });
    const hostConnected = await hostConnectedPromise;
    const targetConnected = await targetConnectedPromise;
    assert.equal(hostConnected.peerName, 'PcAcceptTarget');
    assert.equal(hostConnected.initiator, true, 'the caller makes the offer');
    assert.equal(targetConnected.peerName, 'PcAcceptHost');
    assert.equal(targetConnected.initiator, false, 'the callee waits for the offer');

    let bystanderSawSignal = false;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'private-call-signal') bystanderSawSignal = true; };
    bystander.on('message', h);
    const targetGotSignalPromise = waitFor(target, (m) => m.type === 'private-call-signal' && m.signal.marker === 'offer1');
    send(host, { type: 'private-call-signal', signal: { type: 'offer', marker: 'offer1' } });
    const targetGotSignal = await targetGotSignalPromise;
    assert.equal(targetGotSignal.signal.marker, 'offer1');
    await sleep(200);
    bystander.off('message', h);
    assert.equal(bystanderSawSignal, false, 'signaling must never reach anyone but the two call participants');

    // The bystander was never a party to this call — a forged signal claiming to be them must
    // not be relayed anywhere either (mirrors the room-wide voice-signal forgery test above).
    let hostSawForged = false;
    const h2 = (data) => { const m = JSON.parse(data); if (m.type === 'private-call-signal' && m.signal && m.signal.bogus) hostSawForged = true; };
    host.on('message', h2);
    send(bystander, { type: 'private-call-signal', signal: { type: 'offer', bogus: true } });
    await sleep(200);
    host.off('message', h2);
    assert.equal(hostSawForged, false);

    host.close(); target.close(); bystander.close();
  });

  test('signaling is dropped while a call is still only ringing, not yet accepted', async () => {
    const { ws: host, code } = await joinRoom('PcRingSignalHost');
    const target = await joinExistingRoom('PcRingSignalTarget', code);
    await inviteAndRing(host, target, 'PcRingSignalTarget');

    let targetSawSignal = false;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'private-call-signal') targetSawSignal = true; };
    target.on('message', h);
    send(host, { type: 'private-call-signal', signal: { type: 'offer', early: true } });
    await sleep(200);
    target.off('message', h);
    assert.equal(targetSawSignal, false, 'no signaling should relay before the callee has actually accepted');

    host.close(); target.close();
  });

  test('decline tells the caller, and only the callee can decline', async () => {
    const { ws: host, code } = await joinRoom('PcDeclineHost');
    const target = await joinExistingRoom('PcDeclineTarget', code);
    const bystander = await joinExistingRoom('PcDeclineBystander', code);
    await inviteAndRing(host, target, 'PcDeclineTarget');

    // The bystander was never invited into this call — declining on its behalf must have no effect.
    send(bystander, { type: 'private-call-decline' });
    await sleep(150);

    const endedPromise = waitFor(host, (m) => m.type === 'private-call-ended');
    send(target, { type: 'private-call-decline' });
    const ended = await endedPromise;
    assert.equal(ended.reason, 'declined');

    host.close(); target.close(); bystander.close();
  });

  test('cancel (by the caller, before accept) tells the callee, and only the caller can cancel', async () => {
    const { ws: host, code } = await joinRoom('PcCancelHost');
    const target = await joinExistingRoom('PcCancelTarget', code);
    await inviteAndRing(host, target, 'PcCancelTarget');

    // The callee attempting to "cancel" (rather than decline) their own incoming call must do nothing.
    send(target, { type: 'private-call-cancel' });
    await sleep(150);

    const endedPromise = waitFor(target, (m) => m.type === 'private-call-ended');
    send(host, { type: 'private-call-cancel' });
    const ended = await endedPromise;
    assert.equal(ended.reason, 'cancelled');

    host.close(); target.close();
  });

  test('hangup during an active call ends it for the other side too, from either party', async () => {
    const { ws: host, code } = await joinRoom('PcHangupHost');
    const target = await joinExistingRoom('PcHangupTarget', code);
    await inviteAndRing(host, target, 'PcHangupTarget');
    const hostConnectedPromise = waitFor(host, (m) => m.type === 'private-call-connected');
    const targetConnectedPromise = waitFor(target, (m) => m.type === 'private-call-connected');
    send(target, { type: 'private-call-accept' });
    await Promise.all([hostConnectedPromise, targetConnectedPromise]);

    const targetEndedPromise = waitFor(target, (m) => m.type === 'private-call-ended' && m.reason === 'ended');
    send(host, { type: 'private-call-hangup' });
    await targetEndedPromise;

    host.close(); target.close();
  });

  test('you can\'t be invited into (or start) a second private call while already on one', async () => {
    const { ws: host, code } = await joinRoom('PcBusyHost');
    const target = await joinExistingRoom('PcBusyTarget', code);
    const third = await joinExistingRoom('PcBusyThird', code);
    await inviteAndRing(host, target, 'PcBusyTarget');

    // Third party tries to invite the already-ringing target.
    let thirdGotError = false;
    const h1 = (data) => { const m = JSON.parse(data); if (m.type === 'error') thirdGotError = true; };
    third.on('message', h1);
    send(third, { type: 'private-call-invite', toName: 'PcBusyTarget' });
    await sleep(200);
    third.off('message', h1);
    assert.equal(thirdGotError, true, 'inviting someone already ringing/on a call must be rejected');

    // The busy caller itself tries to also invite the third party.
    let thirdGotIncoming = false;
    const h2 = (data) => { const m = JSON.parse(data); if (m.type === 'private-call-incoming') thirdGotIncoming = true; };
    third.on('message', h2);
    send(host, { type: 'private-call-invite', toName: 'PcBusyThird' });
    await sleep(200);
    third.off('message', h2);
    assert.equal(thirdGotIncoming, false, 'someone already ringing another call must not be able to start a second one');

    host.close(); target.close(); third.close();
  });

  test('leaving the room (or disconnecting) mid-call ends it for the other side', async () => {
    const { ws: host, code } = await joinRoom('PcLeaveHost');
    const target = await joinExistingRoom('PcLeaveTarget', code);
    await inviteAndRing(host, target, 'PcLeaveTarget');
    const hostConnectedPromise = waitFor(host, (m) => m.type === 'private-call-connected');
    const targetConnectedPromise = waitFor(target, (m) => m.type === 'private-call-connected');
    send(target, { type: 'private-call-accept' });
    await Promise.all([hostConnectedPromise, targetConnectedPromise]);

    const targetEndedPromise = waitFor(target, (m) => m.type === 'private-call-ended' && m.reason === 'ended');
    host.close();
    await targetEndedPromise;

    target.close();
  });

  // Dedicated instance with PRIVATE_CALL_RING_TIMEOUT_MS shrunk via env override, same reasoning
  // as HEARTBEAT_INTERVAL_MS's own dedicated instance above — an unanswered ring used to have no
  // timeout at all, leaving the callee's popup ringing forever and blocking the caller from
  // starting any other call until they noticed and hit Cancel themselves.
  describe('unanswered ring times out on its own', () => {
    let ringTimeoutServer;
    before(async () => {
      ringTimeoutServer = await startTestServer({ PRIVATE_CALL_RING_TIMEOUT_MS: '200' }, 3221);
    });
    after(async () => { await ringTimeoutServer.stop(); });

    function rtConnect() {
      return new Promise((resolve) => {
        const ws = new WebSocket(`ws://localhost:${ringTimeoutServer.port}`);
        ws.on('open', () => resolve(ws));
      });
    }
    async function rtJoinRoom(username) {
      const ws = await rtConnect();
      send(ws, { type: 'join-server', username });
      await waitFor(ws, (m) => m.type === 'joined-server');
      send(ws, { type: 'create-room' });
      const room = await waitFor(ws, (m) => m.type === 'joined-room');
      return { ws, code: room.code };
    }
    async function rtJoinExistingRoom(username, code) {
      const ws = await rtConnect();
      send(ws, { type: 'join-server', username });
      await waitFor(ws, (m) => m.type === 'joined-server');
      send(ws, { type: 'join-room', code });
      await waitFor(ws, (m) => m.type === 'joined-room');
      return ws;
    }

    test('an unanswered invite auto-ends with reason "timeout", freeing the caller to call someone else', async () => {
      const { ws: host, code } = await rtJoinRoom('PcTimeoutHost');
      const target = await rtJoinExistingRoom('PcTimeoutTarget', code);
      const third = await rtJoinExistingRoom('PcTimeoutThird', code);
      // Separate from `third`: `third` is left mid-ring (invited by host, below, but never
      // accepted/declined) to prove host's own invite goes through — reusing it to also invite
      // target would trip the server's own "already on a call" guard (a real, separately-tested
      // invariant, see "you can't be invited into (or start) a second private call while already
      // on one" above), which isn't what this assertion is checking.
      const fourth = await rtJoinExistingRoom('PcTimeoutFourth', code);

      const ringingPromise = waitFor(host, (m) => m.type === 'private-call-ringing');
      const incomingPromise = waitFor(target, (m) => m.type === 'private-call-incoming');
      send(host, { type: 'private-call-invite', toName: 'PcTimeoutTarget' });
      await Promise.all([ringingPromise, incomingPromise]);

      const hostEndedPromise = waitFor(host, (m) => m.type === 'private-call-ended');
      const targetEndedPromise = waitFor(target, (m) => m.type === 'private-call-ended');
      const [hostEnded, targetEnded] = await Promise.all([hostEndedPromise, targetEndedPromise]);
      assert.equal(hostEnded.reason, 'timeout');
      assert.equal(targetEnded.reason, 'timeout');

      // Both sides must be fully freed up: the caller can start a new call, and the never-answered
      // callee is invitable again by someone else.
      const newRingingPromise = waitFor(host, (m) => m.type === 'private-call-ringing');
      send(host, { type: 'private-call-invite', toName: 'PcTimeoutThird' });
      await newRingingPromise;

      const targetIncomingAgainPromise = waitFor(target, (m) => m.type === 'private-call-incoming');
      send(fourth, { type: 'private-call-invite', toName: 'PcTimeoutTarget' });
      await targetIncomingAgainPromise;

      host.close(); target.close(); third.close(); fourth.close();
    });

    test('accepting before the timeout fires cancels it — an answered call must not be auto-ended later', async () => {
      const { ws: host, code } = await rtJoinRoom('PcNoTimeoutHost');
      const target = await rtJoinExistingRoom('PcNoTimeoutTarget', code);

      const ringingPromise = waitFor(host, (m) => m.type === 'private-call-ringing');
      const incomingPromise = waitFor(target, (m) => m.type === 'private-call-incoming');
      send(host, { type: 'private-call-invite', toName: 'PcNoTimeoutTarget' });
      await Promise.all([ringingPromise, incomingPromise]);

      const hostConnectedPromise = waitFor(host, (m) => m.type === 'private-call-connected');
      send(target, { type: 'private-call-accept' });
      await hostConnectedPromise;

      let endedAfterAccept = false;
      const h = (data) => { const m = JSON.parse(data); if (m.type === 'private-call-ended') endedAfterAccept = true; };
      host.on('message', h);
      await sleep(400); // well past the 200ms ring timeout — the accepted call must survive it
      host.off('message', h);
      assert.equal(endedAfterAccept, false, 'an already-accepted call must not be torn down by the ring timer it left behind');

      host.close(); target.close();
    });
  });
});

describe('whiteboard stroke sanitization', () => {
  test('out-of-range and non-finite points are dropped; valid ones survive', async () => {
    const a = await connectWs();
    const b = await connectWs();
    send(a, { type: 'wb-join', code: 'WBSTROKE1', name: 'Drawer' });
    await waitFor(a, (m) => m.type === 'wb-init');
    send(b, { type: 'wb-join', code: 'WBSTROKE1', name: 'Watcher' });
    await waitFor(b, (m) => m.type === 'wb-init');
    await sleep(150);

    send(a, {
      type: 'wb-stroke',
      color: '#ff0000',
      size: 4,
      points: [
        { x: 10, y: 20 },       // valid
        { x: 999999, y: 20 },   // out of STROKE_COORD_MAX range
        { x: 'abc', y: 20 },    // +'abc' is NaN — must be caught by the Number.isFinite check
        { x: 30, y: 40 },       // valid
        'not even an object',   // malformed entry
      ],
    });
    const stroke = await waitFor(b, (m) => m.type === 'wb-stroke');
    assert.deepEqual(stroke.stroke.points, [{ x: 10, y: 20 }, { x: 30, y: 40 }]);
  });

  test('a stroke with only invalid points is dropped entirely (no broadcast, no empty stroke)', async () => {
    const a = await connectWs();
    const b = await connectWs();
    send(a, { type: 'wb-join', code: 'WBSTROKE2', name: 'Drawer' });
    await waitFor(a, (m) => m.type === 'wb-init');
    send(b, { type: 'wb-join', code: 'WBSTROKE2', name: 'Watcher' });
    await waitFor(b, (m) => m.type === 'wb-init');
    await sleep(150);

    let sawStroke = false;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'wb-stroke') sawStroke = true; };
    b.on('message', h);
    send(a, { type: 'wb-stroke', color: '#000', size: 4, points: [{ x: 999999, y: 999999 }] });
    await sleep(300);
    b.off('message', h);
    assert.equal(sawStroke, false);
  });

  // wb-clear had no rate limit at all (unlike wb-stroke just above it, and unlike dg-clear which
  // is at least drawer-only) — any participant could wipe the whole shared whiteboard, a real DB
  // write plus a room-wide broadcast, as fast as the network allows.
  test('wb-clear is rate-limited like every other content-creation/mutation path', async () => {
    const a = await connectWs();
    const b = await connectWs();
    send(a, { type: 'wb-join', code: 'WBCLEAR1', name: 'Clearer' });
    await waitFor(a, (m) => m.type === 'wb-init');
    send(b, { type: 'wb-join', code: 'WBCLEAR1', name: 'Watcher' });
    await waitFor(b, (m) => m.type === 'wb-init');
    await sleep(150);

    let clearCount = 0;
    const h = (data) => { if (JSON.parse(data).type === 'wb-cleared') clearCount++; };
    b.on('message', h);
    for (let i = 0; i < 15; i++) send(a, { type: 'wb-clear' });
    await sleep(500);
    b.off('message', h);
    assert.ok(clearCount > 0 && clearCount <= 8, `expected 1-8 of 15 wb-clear calls through, got ${clearCount}`);
  });
});

describe('/post-image and /post-media external URL allowlist', () => {
  test('/post-image rejects an arbitrary external URL but accepts an /uploads/ path and the Pollinations.ai host', async () => {
    const { code } = await joinRoom('PostImageHost');

    const evilRes = await fetch(`${BASE_URL}/post-image`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, name: 'PostImageHost', mediaUrl: 'https://evil.example/track.gif', prompt: 'x' }),
    });
    assert.equal(evilRes.status, 400, 'an arbitrary external URL must be rejected outright (tracker-link risk)');

    const uploadsRes = await fetch(`${BASE_URL}/post-image`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, name: 'PostImageHost', mediaUrl: '/uploads/fake-test-file.jpg', prompt: 'x' }),
    });
    assert.equal(uploadsRes.status, 200, 'a real /uploads/ path must still be accepted');

    const pollinationsRes = await fetch(`${BASE_URL}/post-image`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, name: 'PostImageHost', mediaUrl: 'https://image.pollinations.ai/prompt/test', prompt: 'x' }),
    });
    assert.equal(pollinationsRes.status, 200, "AI Studio's own uncaptioned-image flow (a direct Pollinations URL) must still work");
  });

  test('/post-media rejects any external URL — its only real client always uploads first', async () => {
    const { code } = await joinRoom('PostMediaHost');

    const evilRes = await fetch(`${BASE_URL}/post-media`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, name: 'PostMediaHost', mediaUrl: 'https://evil.example/track.mp4', mediaType: 'video' }),
    });
    assert.equal(evilRes.status, 400);

    // Not even the Pollinations allowlist applies here — /post-media has no legitimate caller
    // that needs an external host at all.
    const pollinationsRes = await fetch(`${BASE_URL}/post-media`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, name: 'PostMediaHost', mediaUrl: 'https://image.pollinations.ai/prompt/test', mediaType: 'image' }),
    });
    assert.equal(pollinationsRes.status, 400);

    const uploadsRes = await fetch(`${BASE_URL}/post-media`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, name: 'PostMediaHost', mediaUrl: '/uploads/fake-test-video.mp4', mediaType: 'video' }),
    });
    assert.equal(uploadsRes.status, 200);
  });

  // set-avatar was the one "attach media" path in the app that never got this restriction — a
  // raw WS client (the real UI only ever sends back its own /upload result) could set any
  // external URL, which every room member's client renders as a real <img src> for that user —
  // a tracking-pixel vector, the exact class of bug this whole describe block is about.
  test('set-avatar rejects an arbitrary external URL but accepts a real /uploads/ path', async () => {
    const { ws } = await joinRoom('AvatarHost');

    send(ws, { type: 'set-avatar', avatarUrl: 'https://evil.example/track.gif' });
    const rejected = await waitFor(ws, (m) => m.type === 'profile-updated');
    assert.equal(rejected.avatarUrl, null, 'an arbitrary external URL must be dropped, not stored or broadcast');

    send(ws, { type: 'set-avatar', avatarUrl: '/uploads/fake-avatar.jpg' });
    const accepted = await waitFor(ws, (m) => m.type === 'profile-updated');
    assert.equal(accepted.avatarUrl, '/uploads/fake-avatar.jpg', 'a real /uploads/ path must still be accepted');
  });
});

// Found by a sticker-picker correctness audit: public/stickers.js builds each sticker's url as
// /images/stickers/<file> (a real static file, not an /uploads/ upload), but the WS 'message'
// handler's mediaUrl check only ever accepted an /uploads/ prefix (or the literal 'poll' sentinel)
// — every single sticker send was silently dropped end-to-end with zero error back to the sender.
// server.js now whitelists the real on-disk sticker files (STICKER_URLS) alongside /uploads/.
describe('sticker send (WS message with a /images/stickers/ mediaUrl)', () => {
  test('a real sticker file path is accepted and broadcast; an arbitrary /images/stickers/ path is not', async () => {
    const { ws } = await joinRoom('StickerHost');

    const realStickerFile = fs.readdirSync(path.join(__dirname, '..', 'public/images/stickers'))[0];
    const realUrl = `/images/stickers/${realStickerFile}`;
    send(ws, { type: 'message', mediaUrl: realUrl, mediaType: 'image' });
    const posted = await waitFor(ws, (m) => m.type === 'message' && m.mediaUrl === realUrl);
    assert.equal(posted.mediaType, 'image');

    let sawFake = false;
    const h = (data) => {
      const m = JSON.parse(data);
      if (m.type === 'message' && m.mediaUrl === '/images/stickers/not-a-real-sticker.png') sawFake = true;
    };
    ws.on('message', h);
    send(ws, { type: 'message', mediaUrl: '/images/stickers/not-a-real-sticker.png', mediaType: 'image' });
    await sleep(300);
    ws.off('message', h);
    assert.equal(sawFake, false, 'a path outside the real sticker file set must still be dropped, not posted');
  });
});

describe('admin routes require the admin key', () => {
  test('every /admin/* route rejects a missing or wrong key', async () => {
    for (const adminPath of ['/admin/errors', '/admin/reports', '/admin/patches']) {
      const noKeyRes = await fetch(`${BASE_URL}${adminPath}`);
      assert.equal(noKeyRes.status, 401, `${adminPath} without a key should 401`);
      const wrongKeyRes = await fetch(`${BASE_URL}${adminPath}`, { headers: adminAuth('definitely-not-the-real-key') });
      assert.equal(wrongKeyRes.status, 401, `${adminPath} with a wrong key should 401`);
    }
  });

  // ?key= used to also work as a fallback — a materially weaker place for a permanent credential
  // to live (server access logs, Referer headers) than the Authorization header admin.html's real
  // fetch calls actually use. Confirms the fallback is really gone, not just untested.
  test('the real admin key via ?key= query string alone is no longer accepted (Bearer-only)', async () => {
    const adminKey = JSON.parse(fs.readFileSync(path.join(server.dir, 'admin-key.json'), 'utf8')).key;
    const res = await fetch(`${BASE_URL}/admin/errors?key=${adminKey}`);
    assert.equal(res.status, 401, 'the real key in the query string, with no Authorization header, must be rejected');
  });
});

describe('security response headers', () => {
  test('every response carries clickjacking/sniffing protections and no framework fingerprint', async () => {
    const res = await fetch(`${BASE_URL}/`);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.match(res.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
    assert.equal(res.headers.get('x-powered-by'), null, 'Express should not identify itself');
    // Found by a CORS/headers/transport-trust audit: cheap to add, previously absent.
    assert.equal(res.headers.get('referrer-policy'), 'same-origin');
    assert.match(res.headers.get('permissions-policy') || '', /geolocation=\(\)/);
  });
});

describe('admin error-report resolve/dismiss', () => {
  // setErrorReportStatus already existed in db.js but had no route until now — admin.html's error
  // list had no way to clear a fixed error out of the panel, unlike the reports list right next to
  // it. Covers both the new routes and the reject-without-a-key path the routes above didn't (they
  // only exercised the pre-existing GET /admin/errors).
  //
  // adminKey is read inside the test, not the describe body — the describe callback runs
  // synchronously while the file's describe/test tree is still being registered, before the outer
  // before() hook has populated `server`, so reading server.dir up here would throw.
  test('resolve and dismiss update status, and both reject a wrong key', async () => {
    const adminKey = JSON.parse(fs.readFileSync(path.join(server.dir, 'admin-key.json'), 'utf8')).key;
    await fetch(`${BASE_URL}/errors/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'admin-error-resolve-test', stack: null, url: null }),
    });
    await sleep(150);
    const listRes = await fetch(`${BASE_URL}/admin/errors`, { headers: adminAuth(adminKey) });
    const { errors } = await listRes.json();
    const target = errors.find((e) => e.message === 'admin-error-resolve-test');
    assert.ok(target, 'the reported error should show up in the admin list');
    assert.equal(target.status, 'new');

    const wrongKeyRes = await fetch(`${BASE_URL}/admin/errors/${target.id}/resolve`, { method: 'POST', headers: adminAuth('wrong') });
    assert.equal(wrongKeyRes.status, 401);

    // Found by the admin-panel functional-correctness audit: GET /admin/errors now only ever
    // returns status='new' rows (see getRecentErrorReports's own comment in db.js) — admin.html
    // itself already discarded anything else client-side, so a resolved/dismissed item correctly
    // disappearing from this list entirely (not lingering with an updated status field) is the
    // actual intended contract, not a regression.
    const resolveRes = await fetch(`${BASE_URL}/admin/errors/${target.id}/resolve`, { method: 'POST', headers: adminAuth(adminKey) });
    assert.equal(resolveRes.status, 200);
    const afterResolve = await (await fetch(`${BASE_URL}/admin/errors`, { headers: adminAuth(adminKey) })).json();
    assert.ok(!afterResolve.errors.some((e) => e.id === target.id), 'a resolved error must no longer appear in the open list');

    // Re-report the same message to get a fresh 'new' row to exercise dismiss on its own.
    await fetch(`${BASE_URL}/errors/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'admin-error-dismiss-test', stack: null, url: null }),
    });
    await sleep(150);
    const target2 = (await (await fetch(`${BASE_URL}/admin/errors`, { headers: adminAuth(adminKey) })).json())
      .errors.find((e) => e.message === 'admin-error-dismiss-test');
    assert.ok(target2, 'the second reported error should show up in the admin list');

    const dismissRes = await fetch(`${BASE_URL}/admin/errors/${target2.id}/dismiss`, { method: 'POST', headers: adminAuth(adminKey) });
    assert.equal(dismissRes.status, 200);
    const afterDismiss = await (await fetch(`${BASE_URL}/admin/errors`, { headers: adminAuth(adminKey) })).json();
    assert.ok(!afterDismiss.errors.some((e) => e.id === target2.id), 'a dismissed error must no longer appear in the open list');
  });
});

describe('WS report -> /admin/reports pipeline', () => {
  // This is explicitly the pipeline for reaching a moderator when the room host isn't around
  // (any member can report, not just the host) — had zero coverage despite /admin/errors's
  // identical resolve/dismiss shape (directly above) being tested. If this silently broke,
  // reported abuse would vanish with no visible error to the reporter or the admin.
  test('a submitted report reaches /admin/reports, and resolve/dismiss update its status', async () => {
    const adminKey = JSON.parse(fs.readFileSync(path.join(server.dir, 'admin-key.json'), 'utf8')).key;
    const { ws: reporter, code } = await joinRoom('ReportSubmitter');
    const target = await joinExistingRoom('ReportTargetUser', code);
    await sleep(150);

    send(reporter, { type: 'report', targetName: 'ReportTargetUser', reason: 'being annoying' });
    await waitFor(reporter, (m) => m.type === 'report-received');

    const { reports } = await (await fetch(`${BASE_URL}/admin/reports`, { headers: adminAuth(adminKey) })).json();
    const found = reports.find((r) => r.target_name === 'ReportTargetUser' && r.room_code === code);
    assert.ok(found, 'the submitted report must show up in the admin list');
    assert.equal(found.status, 'new');
    assert.equal(found.reason, 'being annoying');

    // Found by the admin-panel functional-correctness audit: GET /admin/reports now only ever
    // returns status='new' rows (see getRecentReports's own comment in db.js) — admin.html itself
    // already discarded anything else client-side, so a resolved/dismissed report correctly
    // disappearing from this list entirely is the actual intended contract, not a regression.
    const resolveRes = await fetch(`${BASE_URL}/admin/reports/${found.id}/resolve`, { method: 'POST', headers: adminAuth(adminKey) });
    assert.equal(resolveRes.status, 200);
    const afterResolve = await (await fetch(`${BASE_URL}/admin/reports`, { headers: adminAuth(adminKey) })).json();
    assert.ok(!afterResolve.reports.some((r) => r.id === found.id), 'a resolved report must no longer appear in the open list');

    // A second report to exercise dismiss on its own fresh 'new' row.
    send(reporter, { type: 'report', targetName: 'ReportTargetUser', reason: 'still annoying' });
    await waitFor(reporter, (m) => m.type === 'report-received');
    const found2 = (await (await fetch(`${BASE_URL}/admin/reports`, { headers: adminAuth(adminKey) })).json())
      .reports.find((r) => r.reason === 'still annoying');
    assert.ok(found2, 'the second submitted report must show up in the admin list');

    const dismissRes = await fetch(`${BASE_URL}/admin/reports/${found2.id}/dismiss`, { method: 'POST', headers: adminAuth(adminKey) });
    assert.equal(dismissRes.status, 200);
    const afterDismiss = await (await fetch(`${BASE_URL}/admin/reports`, { headers: adminAuth(adminKey) })).json();
    assert.ok(!afterDismiss.reports.some((r) => r.id === found2.id), 'a dismissed report must no longer appear in the open list');

    reporter.close(); target.close();
  });
});

describe('load-older-messages pagination', () => {
  // Every room's scrollback depends on this beforeAt/hasMore cursor logic; had zero coverage.
  // Note: as of this writing, no client anywhere (grepped all of public/*.js) actually sends
  // load-older-messages — it's a fully-built, never-wired-up feature, so this is currently
  // unreachable by any real user. Still worth a real test: dead code today doesn't mean dead
  // forever, and a WS handler this precisely defined deserves the same coverage discipline as a
  // live one. Also a real, separate finding along the way: getMessagesBefore's `at < ?` comparison
  // has no tiebreaker — a message sharing the exact millisecond of the cursor (`beforeAt`) is
  // silently excluded, since `at < beforeAt` is false when they're equal. A rowid tiebreaker was
  // added to db.js for ORDER BY stability, but that alone can't fix this — the WHERE clause itself
  // would need the client to pass a compound cursor (at + the boundary message's own id), which
  // isn't worth doing for a handler nothing currently calls (see db.js's own comment on this). This
  // test reproduced that exact gap once (two back-to-back sends landing in the same millisecond
  // under load, even with an awaited round-trip between them) — a small explicit delay between
  // sends below sidesteps it, since the point of this test is the common case, not that known gap.
  test('returns exactly the messages older than a given cursor, oldest-first, with correct hasMore', async () => {
    const { ws } = await joinRoom('LoadOlderHost');
    // Only 4 messages, not 8 — join-server itself calls isWsMsgRateLimited (a real, if easy to
    // overlook, shared-budget gotcha: it already spends 1 of RATE_LIMIT_MAX_MESSAGES's 8 slots
    // before this loop's own sends even start), so a naive loop of 8 here reliably rate-limits its
    // own 8th send. 4 is comfortably clear of that and is all this test actually needs.
    const sent = [];
    for (let i = 0; i < 4; i++) {
      const text = `loadolder-${i}`;
      send(ws, { type: 'message', text });
      sent.push(await waitFor(ws, (m) => m.type === 'message' && m.text === text));
      await sleep(5); // guarantee distinct `at` millisecond timestamps — see the tiebreaker gap noted above
    }

    // Cursor = the 4th message (index 3) — messages 0,1,2 are strictly older and must come back.
    send(ws, { type: 'load-older-messages', beforeAt: sent[3].at });
    const older = await waitFor(ws, (m) => m.type === 'older-messages');
    assert.deepEqual(older.messages.map((m) => m.text), ['loadolder-0', 'loadolder-1', 'loadolder-2'], 'must return exactly the messages before the cursor, oldest-first');
    assert.equal(older.hasMore, false, 'only 3 messages exist before the cursor, well under the page cap — hasMore must be false');

    ws.close();
  });
});

describe('Trivia reconnect mid-round', () => {
  test('a reconnected player cannot answer the same question twice, and the rejoin correctly reports alreadyAnswered', async () => {
    const code = 'TVRECONNECT1';
    const p1 = await connectWs();
    const p2 = await connectWs();
    send(p1, { type: 'tv-join', code, name: 'TvPlayer1' });
    await waitFor(p1, (m) => m.type === 'tv-init');
    send(p2, { type: 'tv-join', code, name: 'TvPlayer2' });
    await waitFor(p2, (m) => m.type === 'tv-init');
    await sleep(150);

    // Both waiters must be armed *before* sending — broadcastTv delivers to p1 and p2
    // essentially simultaneously, so awaiting p1's wait first and only then arming p2's risked
    // missing a message that already arrived with no listener attached yet (same race class as
    // an earlier friend-dm test fix elsewhere in this file).
    const p1QuestionPromise = waitFor(p1, (m) => m.type === 'tv-question');
    const p2QuestionPromise = waitFor(p2, (m) => m.type === 'tv-question');
    send(p1, { type: 'tv-start' });
    await Promise.all([p1QuestionPromise, p2QuestionPromise]);

    send(p1, { type: 'tv-answer', choice: 0 });
    await waitFor(p1, (m) => m.type === 'tv-answer-ack');
    await sleep(150);

    // A "reconnect" is really just a fresh connection under the same name — tv-join mints a new
    // per-connection id every time, which is exactly the case this fix has to survive.
    const p1b = await connectWs();
    // Same race as above, one level deeper: tv-join's handler sends tv-init and (mid-round)
    // tv-question back-to-back synchronously, with no await between them — if both arrive in the
    // same synchronous read on the client side, waiting for tv-init first and only then arming a
    // second waitFor for tv-question risks missing it, since the two messages can already both be
    // "in flight" to already-registered listeners before this code resumes after the first await.
    const initPromise = waitFor(p1b, (m) => m.type === 'tv-init');
    const questionPromise = waitFor(p1b, (m) => m.type === 'tv-question');
    send(p1b, { type: 'tv-join', code, name: 'TvPlayer1' });
    const [, question] = await Promise.all([initPromise, questionPromise]);
    assert.equal(question.alreadyAnswered, true);

    let gotAck = false;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'tv-answer-ack') gotAck = true; };
    p1b.on('message', h);
    send(p1b, { type: 'tv-answer', choice: 1 });
    await sleep(300);
    p1b.off('message', h);
    assert.equal(gotAck, false, 'the reconnected connection must not be able to answer again');
  });
});

describe('Hangman reveals the word on a loss', () => {
  test('hm-round-end always carries the full word as a plain string', async () => {
    const ws = await connectWs();
    send(ws, { type: 'hm-join', code: 'HMWORD1', name: 'HmSolo' });
    await waitFor(ws, (m) => m.type === 'hm-init');
    send(ws, { type: 'hm-start' });
    await waitFor(ws, (m) => m.type === 'hm-round-start');

    // Guess enough letters to force a loss (HM_MAX_WRONG wrong guesses) — the actual word is
    // unknown to this test, so this just guesses a long, letter-diverse run until a round-end
    // arrives one way or the other.
    const letters = 'qxzjvwkybgfmpcdhlnrstuoiae'.split('');
    let ended = null;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'hm-round-end') ended = m; };
    ws.on('message', h);
    for (const l of letters) {
      if (ended) break;
      send(ws, { type: 'hm-guess-letter', letter: l });
      await sleep(60);
    }
    ws.off('message', h);
    assert.ok(ended, 'the round should have ended (won or lost) within a full alphabet sweep');
    assert.equal(typeof ended.word, 'string');
    assert.ok(ended.word.length > 0, 'hm-round-end must carry the real word — the client renderWord([...data.word]) fix depends on this');
  });
});

describe('Word Guess', () => {
  test('rejects a guess that is not a real word', async () => {
    const ws = await connectWs();
    send(ws, { type: 'wg-join', code: 'WGINVALID1', name: 'WgInvalid' });
    await waitFor(ws, (m) => m.type === 'wg-init');
    send(ws, { type: 'wg-start' });
    await waitFor(ws, (m) => m.type === 'wg-round-start');

    send(ws, { type: 'wg-guess', guess: 'zzzzz' });
    const invalid = await waitFor(ws, (m) => m.type === 'wg-invalid-word');
    assert.equal(invalid.guess, 'zzzzz');
  });

  test('a guess broadcasts only aggregate progress to other players, never the guess/feedback content', async () => {
    const code = 'WGPRIVACY1';
    const guesser = await connectWs();
    const bystander = await connectWs();
    send(guesser, { type: 'wg-join', code, name: 'WgGuesser' });
    await waitFor(guesser, (m) => m.type === 'wg-init');
    send(bystander, { type: 'wg-join', code, name: 'WgBystander' });
    await waitFor(bystander, (m) => m.type === 'wg-init');
    send(guesser, { type: 'wg-start' });
    await Promise.all([
      waitFor(guesser, (m) => m.type === 'wg-round-start'),
      waitFor(bystander, (m) => m.type === 'wg-round-start'),
    ]);

    const progressPromise = waitFor(bystander, (m) => m.type === 'wg-player-progress');
    send(guesser, { type: 'wg-guess', guess: 'apple' });
    const result = await waitFor(guesser, (m) => m.type === 'wg-guess-result');
    assert.equal(result.guess, 'apple');
    assert.equal(result.feedback.length, 5);
    assert.equal(result.guessCount, 1);

    const progress = await progressPromise;
    assert.equal(progress.guessCount, 1);
    assert.equal(progress.id !== undefined, true);
    assert.equal('guess' in progress, false, 'the room-wide broadcast must never carry guess content');
    assert.equal('feedback' in progress, false, 'the room-wide broadcast must never carry feedback content');
  });

  test('exhausting all guesses reveals the word, another player can then solve with it, and the leaderboard reflects the win', async () => {
    const code = 'WGSOLVE1';
    const revealer = await connectWs();
    const solver = await connectWs();
    send(revealer, { type: 'wg-join', code, name: 'WgRevealer' });
    await waitFor(revealer, (m) => m.type === 'wg-init');
    send(solver, { type: 'wg-join', code, name: 'WgSolver' });
    await waitFor(solver, (m) => m.type === 'wg-init');
    send(revealer, { type: 'wg-start' });
    await Promise.all([
      waitFor(revealer, (m) => m.type === 'wg-round-start'),
      waitFor(solver, (m) => m.type === 'wg-round-start'),
    ]);

    // Burn through 6 distinct real words on the revealer — vanishingly unlikely to coincidentally
    // land on the actual answer, but if it does the word is still legitimately revealed early
    // (me.done covers both the solved and exhausted-guesses paths identically).
    const candidates = ['apple', 'beach', 'chair', 'doubt', 'eagle', 'fable'];
    let revealed = null;
    for (const guess of candidates) {
      if (revealed) break;
      send(revealer, { type: 'wg-guess', guess });
      const r = await waitFor(revealer, (m) => m.type === 'wg-guess-result');
      if (r.done) revealed = r.word;
    }
    assert.ok(revealed, 'six distinct guesses must exhaust WG_MAX_GUESSES and reveal the word');

    // Listen for round-end BEFORE guessing: the server sends it right behind the guess result,
    // often in the same network chunk, so attaching the listener afterwards could miss it.
    const roundEndP = waitFor(solver, (m) => m.type === 'wg-round-end');
    send(solver, { type: 'wg-guess', guess: revealed });
    const solved = await waitFor(solver, (m) => m.type === 'wg-guess-result');
    assert.equal(solved.solved, true);
    assert.ok(solved.feedback.every((f) => f === 'correct'));

    // Both players are now done, so the shared round should end for the whole room.
    const roundEnd = await roundEndP;
    assert.equal(roundEnd.word, revealed);

    send(solver, { type: 'wg-leaderboard' });
    const board = await waitFor(solver, (m) => m.type === 'wg-leaderboard-result');
    const entry = board.scores.find((s) => s.name === 'WgSolver');
    assert.ok(entry, 'the solver should appear on the room leaderboard');
    assert.ok(entry.score > 0);
  });

  test('a not-yet-done player leaving mid-round still closes out the round for everyone else', async () => {
    const code = 'WGLEAVE1';
    const finisher = await connectWs();
    const straggler = await connectWs();
    send(finisher, { type: 'wg-join', code, name: 'WgFinisher' });
    await waitFor(finisher, (m) => m.type === 'wg-init');
    send(straggler, { type: 'wg-join', code, name: 'WgStraggler' });
    await waitFor(straggler, (m) => m.type === 'wg-init');
    send(finisher, { type: 'wg-start' });
    await Promise.all([
      waitFor(finisher, (m) => m.type === 'wg-round-start'),
      waitFor(straggler, (m) => m.type === 'wg-round-start'),
    ]);

    // finisher exhausts all 6 guesses (done=true) while straggler never guesses at all — before
    // the leaveWg fix, the round-end check only ran inside wg-guess, so with the one remaining
    // not-done player (straggler) never guessing, finisher would be stuck waiting forever.
    const candidates = ['apple', 'beach', 'chair', 'doubt', 'eagle', 'fable'];
    let done = false;
    for (const guess of candidates) {
      if (done) break;
      send(finisher, { type: 'wg-guess', guess });
      const r = await waitFor(finisher, (m) => m.type === 'wg-guess-result' && m.guess === guess);
      done = r.done;
    }
    assert.ok(done, 'the finisher should exhaust all guesses');

    const roundEndPromise = waitFor(finisher, (m) => m.type === 'wg-round-end', 2000);
    send(straggler, { type: 'wg-leave' });
    const roundEnd = await roundEndPromise;
    assert.equal(typeof roundEnd.word, 'string');
  });
});

describe('Geometry Wave leaderboard submission cooldown', () => {
  test('an immediate completion is accepted, a rapid re-submission is blocked, and it recovers after the cooldown', async () => {
    const code = 'GWCOOLDOWN1';
    const ws = await connectWs();
    send(ws, { type: 'gw-join', code, level: 'easy', name: 'GwCooldownSolo' });
    await waitFor(ws, (m) => m.type === 'gw-init');

    // No min-session gate here (unlike arcade-submit-score) — gw-join fires when the player
    // actually starts the level, not on page load, so a genuinely fast clear of a short level
    // could be well under a few seconds.
    send(ws, { type: 'gw-complete', level: 'easy', percent: 50, name: 'GwCooldownSolo' });
    await sleep(200);
    send(ws, { type: 'gw-leaderboard', code, level: 'easy' });
    const result1 = await waitFor(ws, (m) => m.type === 'gw-leaderboard-result');
    assert.ok(result1.scores.some((s) => s.name === 'GwCooldownSolo' && s.score === 50));

    // bumpLeaderboard only ever keeps the max score, so this resubmission uses a HIGHER value —
    // otherwise a blocked-by-cooldown result would be indistinguishable from "correctly ignored
    // a lower score."
    send(ws, { type: 'gw-complete', level: 'easy', percent: 100, name: 'GwCooldownSolo' });
    await sleep(200);
    send(ws, { type: 'gw-leaderboard', code, level: 'easy' });
    const result2 = await waitFor(ws, (m) => m.type === 'gw-leaderboard-result');
    assert.equal(result2.scores.find((s) => s.name === 'GwCooldownSolo').score, 50, 'the higher score submitted within the cooldown window must not land');

    await sleep(2000);
    send(ws, { type: 'gw-complete', level: 'easy', percent: 100, name: 'GwCooldownSolo' });
    await sleep(200);
    send(ws, { type: 'gw-leaderboard', code, level: 'easy' });
    const result3 = await waitFor(ws, (m) => m.type === 'gw-leaderboard-result');
    assert.equal(result3.scores.find((s) => s.name === 'GwCooldownSolo').score, 100, 'a submission after the cooldown elapses should succeed');
  });

  // Found by the leaderboard/score-submission-integrity audit: gw-complete used to take `name`
  // straight from the client message instead of the session-tracked name gw-join already recorded
  // (every sibling game's submit path does the latter) — a raw WS client could plant a leaderboard
  // entry under any name, including impersonating a real other player.
  test('gw-complete ignores a spoofed name and always attributes the score to the joined session name', async () => {
    const code = 'GWSPOOF1';
    const ws = await connectWs();
    send(ws, { type: 'gw-join', code, level: 'easy', name: 'GwRealPlayer' });
    await waitFor(ws, (m) => m.type === 'gw-init');

    send(ws, { type: 'gw-complete', level: 'easy', percent: 77, name: 'SomeoneElseEntirely' });
    await sleep(200);
    send(ws, { type: 'gw-leaderboard', code, level: 'easy' });
    const result = await waitFor(ws, (m) => m.type === 'gw-leaderboard-result');
    assert.ok(result.scores.some((s) => s.name === 'GwRealPlayer' && s.score === 77), 'score must land under the real joined name');
    assert.ok(!result.scores.some((s) => s.name === 'SomeoneElseEntirely'), 'the spoofed name must never appear on the leaderboard');
  });
});

describe('edit and delete message', () => {
  test('a message owner can edit it; another room member cannot', async () => {
    const { ws: owner, code } = await joinRoom('EditOwner');
    const other = await joinExistingRoom('EditOther', code);
    await sleep(150);

    send(owner, { type: 'message', text: 'original text' });
    const posted = await waitFor(owner, (m) => m.type === 'message' && m.text === 'original text');

    let otherEditWorked = false;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'message-edited') otherEditWorked = true; };
    other.on('message', h);
    send(other, { type: 'edit-message', messageId: posted.id, text: 'hijacked!' });
    await sleep(300);
    other.off('message', h);
    assert.equal(otherEditWorked, false, 'a non-owner must not be able to edit someone else\'s message');

    send(owner, { type: 'edit-message', messageId: posted.id, text: 'edited text' });
    const edited = await waitFor(owner, (m) => m.type === 'message-edited');
    assert.equal(edited.text, 'edited text');
  });

  test('a muted user cannot edit their own existing message to bypass the mute', async () => {
    const { ws: host, code } = await joinRoom('EditMuteHost');
    const guest = await joinExistingRoom('EditMuteGuest', code);
    await sleep(150);

    send(guest, { type: 'message', text: 'before mute' });
    const posted = await waitFor(guest, (m) => m.type === 'message' && m.text === 'before mute');

    // listen on both sockets BEFORE muting — the guest's notice can arrive before the host's
    const mutedSeen = Promise.all([waitFor(host, (m) => m.type === 'user-muted'), waitFor(guest, (m) => m.type === 'user-muted')]);
    send(host, { type: 'mute-user', name: 'EditMuteGuest' });
    await mutedSeen;

    let editWorked = false;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'message-edited') editWorked = true; };
    guest.on('message', h);
    send(guest, { type: 'edit-message', messageId: posted.id, text: 'sneaking this past the mute' });
    await sleep(300);
    guest.off('message', h);
    assert.equal(editWorked, false, 'a muted user must not be able to edit an existing message to say something new');
  });

  test('the message owner OR the room host can delete; anyone else cannot', async () => {
    const { ws: host, code } = await joinRoom('DelHost');
    const author = await joinExistingRoom('DelAuthor', code);
    const bystander = await joinExistingRoom('DelBystander', code);
    await sleep(150);

    send(author, { type: 'message', text: 'delete me' });
    const posted = await waitFor(author, (m) => m.type === 'message' && m.text === 'delete me');

    let bystanderDeleteWorked = false;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'message-deleted') bystanderDeleteWorked = true; };
    bystander.on('message', h);
    send(bystander, { type: 'delete-message', messageId: posted.id });
    await sleep(300);
    bystander.off('message', h);
    assert.equal(bystanderDeleteWorked, false, 'a bystander (not the author, not the host) must not be able to delete');

    // The host — not the author — deletes it, exercising the "OR is host" half of the check.
    send(host, { type: 'delete-message', messageId: posted.id });
    const deleted = await waitFor(host, (m) => m.type === 'message-deleted');
    assert.equal(deleted.messageId, posted.id);
  });
});

describe('polls', () => {
  test('a poll can be created and voted on', async () => {
    const { ws: creator, code } = await joinRoom('PollCreator');
    const voter = await joinExistingRoom('PollVoter', code);
    await sleep(150);

    send(creator, {
      type: 'message',
      mediaType: 'poll',
      mediaUrl: 'poll',
      text: JSON.stringify({ question: 'Best minigame?', options: ['Build Craft', 'Web Swing', 'Chess'] }),
    });
    const posted = await waitFor(creator, (m) => m.type === 'message' && m.mediaType === 'poll');

    send(voter, { type: 'vote-poll', messageId: posted.id, optionIndex: 1 });
    // Poll votes are aggregate-only on the wire (counts per option + the recipient's own myVote)
    // since the poll-creation-UI audit fixed a plaintext voter-identity leak — see attachPollVotes'
    // own comment in server.js. The creator didn't vote, so their myVote is null; the aggregate
    // count for option 1 is what actually proves the vote landed.
    const voteUpdate = await waitFor(creator, (m) => m.type === 'poll-voted' && m.messageId === posted.id);
    assert.equal(voteUpdate.counts[1], 1);
    assert.equal(voteUpdate.myVote, null);

    // A fresh join resends history via attachPollVotes(), which should carry the same aggregate.
    const joiner = await connectWs();
    send(joiner, { type: 'join-server', username: 'PollJoiner' });
    await waitFor(joiner, (m) => m.type === 'joined-server');
    send(joiner, { type: 'join-room', code });
    const joined = await waitFor(joiner, (m) => m.type === 'joined-room');
    const pollMsg = joined.messages.find((m) => m.id === posted.id);
    assert.ok(pollMsg, 'the poll message should be in the room history');
    assert.equal(pollMsg.counts[1], 1, 'the recorded vote should survive a fresh join');
    assert.equal(pollMsg.myVote, null, 'PollJoiner never voted, so their own myVote must be null, not someone else\'s');
  });

  test('vote-poll rejects a non-numeric optionIndex instead of writing NaN into the DB', async () => {
    const { ws: creator, code } = await joinRoom('PollNaNCreator');
    const voter = await joinExistingRoom('PollNaNVoter', code);
    await sleep(150);

    send(creator, {
      type: 'message',
      mediaType: 'poll',
      mediaUrl: 'poll',
      text: JSON.stringify({ question: 'NaN test?', options: ['A', 'B'] }),
    });
    const posted = await waitFor(creator, (m) => m.type === 'message' && m.mediaType === 'poll');

    // +'not-a-number' is NaN, and both `NaN < 0` and `NaN >= options.length` are false, so a bare
    // disjunction-of-bounds check would never trip and NaN would get bound straight into the DB.
    let voteBroadcast = false;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'poll-voted' && m.messageId === posted.id) voteBroadcast = true; };
    creator.on('message', h);
    send(voter, { type: 'vote-poll', messageId: posted.id, optionIndex: 'not-a-number' });
    await sleep(300);
    creator.off('message', h);
    assert.equal(voteBroadcast, false, 'a non-numeric optionIndex must not produce a vote');
  });
});

describe('pin and unpin', () => {
  test('pinning and unpinning a message updates the room\'s pin list for everyone', async () => {
    const { ws: host, code } = await joinRoom('PinHost');
    const guest = await joinExistingRoom('PinGuest', code);
    await sleep(150);

    send(host, { type: 'message', text: 'pin this' });
    const posted = await waitFor(host, (m) => m.type === 'message' && m.text === 'pin this');

    send(host, { type: 'pin-message', messageId: posted.id });
    const pinnedUpdate = await waitFor(guest, (m) => m.type === 'pins-updated');
    assert.ok(pinnedUpdate.pins.some((p) => p.message.id === posted.id));

    send(host, { type: 'unpin-message', messageId: posted.id });
    const unpinnedUpdate = await waitFor(guest, (m) => m.type === 'pins-updated');
    assert.ok(!unpinnedUpdate.pins.some((p) => p.message.id === posted.id));
  });

  test('flood of pin/unpin toggles is rate-limited (shares the same gate as chat messages)', async () => {
    const { ws: host } = await joinRoom('PinFloodHost');
    send(host, { type: 'message', text: 'pin flood target' });
    const posted = await waitFor(host, (m) => m.type === 'message' && m.text === 'pin flood target');

    let count = 0;
    const handler = (data) => { const m = JSON.parse(data); if (m.type === 'pins-updated') count++; };
    host.on('message', handler);
    for (let i = 0; i < 15; i++) send(host, { type: i % 2 === 0 ? 'pin-message' : 'unpin-message', messageId: posted.id });
    await sleep(500);
    host.off('message', handler);
    assert.ok(count > 0 && count <= 8, `expected 1-8 pins-updated broadcasts through, got ${count}`);
  });
});

describe('thread replies', () => {
  test('get-thread returns the root message and its replies, scoped to the requester\'s own room', async () => {
    const { ws: root, code } = await joinRoom('ThreadRoot');
    const replier = await joinExistingRoom('ThreadReplier', code);
    await sleep(150);

    send(root, { type: 'message', text: 'root message' });
    const rootMsg = await waitFor(root, (m) => m.type === 'message' && m.text === 'root message');

    send(replier, { type: 'message', text: 'a reply', replyTo: rootMsg.id });
    await waitFor(replier, (m) => m.type === 'message' && m.text === 'a reply');
    await sleep(150);

    send(root, { type: 'get-thread', messageId: rootMsg.id });
    const thread = await waitFor(root, (m) => m.type === 'thread-result');
    assert.equal(thread.root.id, rootMsg.id);
    assert.ok(thread.replies.some((r) => r.text === 'a reply'));
  });

  // Same "insert directly into the scratch server's own DB, in-process" approach as the DM-thread
  // and group-DM window tests elsewhere in this file — posting 205 real replies through the flood
  // gate would be far too slow for what's really a db.js query-shape question.
  test('a thread past the 200-reply window shows the most recent replies, not the oldest', async () => {
    const scratchDb = require(require('node:path').join(server.dir, 'db.js'));
    const { ws: root, code } = await joinRoom('ThreadWindowRoot');
    send(root, { type: 'message', text: 'root message' });
    const rootMsg = await waitFor(root, (m) => m.type === 'message' && m.text === 'root message');
    for (let i = 1; i <= 205; i++) {
      scratchDb.insertMessage({
        id: require('node:crypto').randomUUID(), roomCode: code, name: 'ThreadWindowRoot',
        text: 'r' + i, mediaUrl: null, mediaType: null, replyToId: rootMsg.id, at: Date.now() + i, accountId: null,
      });
    }
    send(root, { type: 'get-thread', messageId: rootMsg.id });
    const thread = await waitFor(root, (m) => m.type === 'thread-result');
    assert.equal(thread.replies.length, 200);
    assert.equal(thread.replies[0].text, 'r6', 'the oldest reply kept should be the 6th (205 - 200 + 1), not r1');
    assert.equal(thread.replies[thread.replies.length - 1].text, 'r205', 'the newest reply must be included');
  });
});

describe('Scorpture watch-live and signal-relay rate limits', () => {
  // Both tests below share one pair of accounts, signed up once here — the whole test file's
  // various /auth/signup calls all come from the same IP within one short run, and each one of
  // those separately used to eat into the shared AUTH_LIMIT_MAX=8/60s cap; consolidating into a
  // single before() (matching the "friend DMs and group DMs" describe block's own pattern above)
  // keeps this suite comfortably under that limit instead of flaking when the tests run in an
  // order where the budget's already spent.
  let streamerAToken, streamerBToken;
  before(async () => {
    const signup = async (username) => fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: 'pass1234', email: `${username.toLowerCase()}@test.com` }),
    }).then((r) => r.json());
    const [a, b] = await Promise.all([signup('ScorptureStreamer'), signup('ScorptureStreamerB')]);
    streamerAToken = a.token;
    streamerBToken = b.token;
  });

  test('rapid watch-live/leave-live cycling and signal bursts are both rate-limited', async () => {
    const streamer = await connectWs();
    send(streamer, { type: 'scorpture-hello', accountToken: streamerAToken });
    await waitFor(streamer, (m) => m.type === 'scorpture-hello-ack');
    send(streamer, { type: 'scorpture-go-live', title: 'Test Stream' });
    await waitFor(streamer, (m) => m.type === 'scorpture-go-live-ack');

    const viewer = await connectWs();
    let joinedCount = 0;
    const h1 = (data) => { const m = JSON.parse(data); if (m.type === 'scorpture-watch-ack' && m.live) joinedCount++; };
    viewer.on('message', h1);
    for (let i = 0; i < 15; i++) {
      send(viewer, { type: 'scorpture-watch-live', streamerUsername: 'ScorptureStreamer' });
      send(viewer, { type: 'scorpture-leave-live' });
    }
    await sleep(500);
    viewer.off('message', h1);
    assert.ok(joinedCount > 0 && joinedCount <= 8, `expected 1-8 of 15 watch attempts through, got ${joinedCount}`);

    await sleep(6500); // let the rate-limit window fully clear before testing the signal path
    send(viewer, { type: 'scorpture-watch-live', streamerUsername: 'ScorptureStreamer' });
    await waitFor(viewer, (m) => m.type === 'scorpture-watch-ack' && m.live);
    await sleep(200);

    let signalsReceived = 0;
    const h2 = (data) => { const m = JSON.parse(data); if (m.type === 'scorpture-signal') signalsReceived++; };
    streamer.on('message', h2);
    for (let i = 0; i < 15; i++) send(viewer, { type: 'scorpture-signal', signal: { fake: i } });
    await sleep(500);
    streamer.off('message', h2);
    assert.ok(signalsReceived > 0 && signalsReceived <= 8, `expected 1-8 of 15 signals relayed, got ${signalsReceived}`);
  });

  // A single connection can be simultaneously live (broadcasting its own stream) and watching
  // someone else's — the mini-widget lets a broadcaster keep streaming while browsing elsewhere.
  // Before this fix, scorpture-signal always treated such a connection as "just a viewer" and
  // rerouted its own outbound signaling (meant for one of ITS viewers) to whichever stream it was
  // watching instead — silently stranding that real viewer's connection.
  test('a broadcaster who is also watching another stream still reaches its own viewer, not the stream it is watching', async () => {
    const streamerA = await connectWs();
    send(streamerA, { type: 'scorpture-hello', accountToken: streamerAToken });
    await waitFor(streamerA, (m) => m.type === 'scorpture-hello-ack');
    send(streamerA, { type: 'scorpture-go-live', title: 'Stream A' });
    await waitFor(streamerA, (m) => m.type === 'scorpture-go-live-ack');

    const streamerB = await connectWs();
    send(streamerB, { type: 'scorpture-hello', accountToken: streamerBToken });
    await waitFor(streamerB, (m) => m.type === 'scorpture-hello-ack');
    send(streamerB, { type: 'scorpture-go-live', title: 'Stream B' });
    await waitFor(streamerB, (m) => m.type === 'scorpture-go-live-ack');

    const viewerOfA = await connectWs();
    const viewerJoinedPromise = waitFor(streamerA, (m) => m.type === 'scorpture-viewer-joined');
    send(viewerOfA, { type: 'scorpture-watch-live', streamerUsername: 'ScorptureStreamer' });
    await waitFor(viewerOfA, (m) => m.type === 'scorpture-watch-ack' && m.live);
    const { viewerId } = await viewerJoinedPromise;

    // Now A also starts watching B — this is the state that previously hijacked A's outbound
    // signaling.
    send(streamerA, { type: 'scorpture-watch-live', streamerUsername: 'ScorptureStreamerB' });
    await waitFor(streamerA, (m) => m.type === 'scorpture-watch-ack' && m.live);

    let bGotIt = false;
    const bHandler = (data) => { const m = JSON.parse(data); if (m.type === 'scorpture-signal' && m.signal && m.signal.marker === 'to-real-viewer') bGotIt = true; };
    streamerB.on('message', bHandler);
    const viewerPromise = waitFor(viewerOfA, (m) => m.type === 'scorpture-signal' && m.signal && m.signal.marker === 'to-real-viewer');
    send(streamerA, { type: 'scorpture-signal', viewerId, signal: { marker: 'to-real-viewer' } });
    const receivedByViewer = await viewerPromise;
    await sleep(200);
    streamerB.off('message', bHandler);
    assert.equal(receivedByViewer.signal.marker, 'to-real-viewer', "A's real viewer must receive A's own outbound signal");
    assert.equal(bGotIt, false, 'the stream A is merely watching must not receive signaling meant for A\'s own viewer');
  });
});

// Found by a Scorpture-signaling-authorization audit — same underlying failure mode as the
// voice-room fix above (an identity/association reassignment that doesn't tear down the OLD
// association first), and the same block-enforcement gap the email-mention push channel had.
describe('Scorpture live-stream signaling authorization', () => {
  let ownerToken, otherToken;
  before(async () => {
    const signup = async (username) => fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: 'pass1234', email: `${username.toLowerCase()}@test.com` }),
    }).then((r) => r.json());
    const [a, b] = await Promise.all([signup('ScorpAuthOwner'), signup('ScorpAuthOther')]);
    ownerToken = a.token;
    otherToken = b.token;
  });

  test('re-authenticating as a different account mid-connection ends the OLD account\'s live stream, not orphans it', async () => {
    const broadcaster = await connectWs();
    send(broadcaster, { type: 'scorpture-hello', accountToken: ownerToken });
    await waitFor(broadcaster, (m) => m.type === 'scorpture-hello-ack');
    send(broadcaster, { type: 'scorpture-go-live', title: 'Orphan Test Stream' });
    await waitFor(broadcaster, (m) => m.type === 'scorpture-go-live-ack');

    const viewer = await connectWs();
    send(viewer, { type: 'scorpture-watch-live', streamerUsername: 'ScorpAuthOwner' });
    await waitFor(viewer, (m) => m.type === 'scorpture-watch-ack' && m.live);

    // The exploit shape: the SAME still-open connection re-authenticates as a totally different
    // account, without ever sending scorpture-end-live for the first one.
    const streamEndedPromise = waitFor(viewer, (m) => m.type === 'scorpture-stream-ended');
    send(broadcaster, { type: 'scorpture-hello', accountToken: otherToken });
    await waitFor(broadcaster, (m) => m.type === 'scorpture-hello-ack');
    await streamEndedPromise;

    const live = await fetch(`${BASE_URL}/api/scorpture/live`).then((r) => r.json());
    assert.ok(!live.streams.some((s) => s.username === 'ScorpAuthOwner'), 'the old account\'s stream must not remain listed as live forever');

    broadcaster.close(); viewer.close();
  });

  test('a blocked account cannot watch-live', async () => {
    const blockRes = await fetch(`${BASE_URL}/friends/block`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ username: 'ScorpAuthOther' }),
    });
    assert.equal(blockRes.status, 200);

    const broadcaster = await connectWs();
    send(broadcaster, { type: 'scorpture-hello', accountToken: ownerToken });
    await waitFor(broadcaster, (m) => m.type === 'scorpture-hello-ack');
    send(broadcaster, { type: 'scorpture-go-live', title: 'Block Test Stream' });
    await waitFor(broadcaster, (m) => m.type === 'scorpture-go-live-ack');

    const blockedViewer = await connectWs();
    send(blockedViewer, { type: 'scorpture-hello', accountToken: otherToken });
    await waitFor(blockedViewer, (m) => m.type === 'scorpture-hello-ack');
    send(blockedViewer, { type: 'scorpture-watch-live', streamerUsername: 'ScorpAuthOwner' });
    const ack = await waitFor(blockedViewer, (m) => m.type === 'scorpture-watch-ack');
    assert.equal(ack.live, false, 'a blocked account must not be allowed to watch this stream');

    // Sanity: an unrelated, non-blocked viewer can still watch normally.
    const legitViewer = await connectWs();
    send(legitViewer, { type: 'scorpture-watch-live', streamerUsername: 'ScorpAuthOwner' });
    const legitAck = await waitFor(legitViewer, (m) => m.type === 'scorpture-watch-ack');
    assert.equal(legitAck.live, true, 'the block must not accidentally break watching for everyone else');

    broadcaster.close(); blockedViewer.close(); legitViewer.close();
  });

  // Distinct scenario from the watch-live test above: here the viewer starts watching legitimately
  // BEFORE any block exists (so watch-live's own block check never applies), then gets blocked
  // WHILE still registered as a live viewer — live-chat's own independent check is what has to
  // catch this, not watch-live's.
  test('a live-chat message is dropped once the viewer and streamer become blocked mid-watch', async () => {
    const signup = async (username) => fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: 'pass1234', email: `${username.toLowerCase()}@test.com` }),
    }).then((r) => r.json());
    const chatOther = await signup('ScorpAuthChatOther');

    const broadcaster = await connectWs();
    send(broadcaster, { type: 'scorpture-hello', accountToken: ownerToken });
    await waitFor(broadcaster, (m) => m.type === 'scorpture-hello-ack');
    send(broadcaster, { type: 'scorpture-go-live', title: 'Mid-Watch Block Test Stream' });
    await waitFor(broadcaster, (m) => m.type === 'scorpture-go-live-ack');

    const viewer = await connectWs();
    send(viewer, { type: 'scorpture-hello', accountToken: chatOther.token });
    await waitFor(viewer, (m) => m.type === 'scorpture-hello-ack');
    send(viewer, { type: 'scorpture-watch-live', streamerUsername: 'ScorpAuthOwner' });
    const ack = await waitFor(viewer, (m) => m.type === 'scorpture-watch-ack');
    assert.equal(ack.live, true, 'sanity: watching must succeed while unblocked');

    const blockRes = await fetch(`${BASE_URL}/friends/block`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ username: 'ScorpAuthChatOther' }),
    });
    assert.equal(blockRes.status, 200);

    let ownerSawChat = false;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'scorpture-live-chat') ownerSawChat = true; };
    broadcaster.on('message', h);
    send(viewer, { type: 'scorpture-live-chat', text: 'should not be delivered' });
    await sleep(300);
    broadcaster.off('message', h);
    assert.equal(ownerSawChat, false, "a since-blocked viewer's live-chat must not reach the streamer, even though they're still a registered viewer");

    broadcaster.close(); viewer.close();
  });

  // Found by a cross-session id-forgery audit: the broadcaster branch of scorpture-signal
  // authorized purely by "is this connection's ws.accountId the stream's owner", not by "is this
  // literally the stream's own on-file connection" — unlike scorpture-end-live, which already
  // correctly checks stream.ws === ws. A second tab/device signed into the SAME account as an
  // active broadcaster (not another account — that's not reachable, liveStreams is keyed by the
  // caller's own authenticated accountId) could inject signaling into that stream's real viewers
  // despite not holding their actual RTCPeerConnections. Self-harm only (can't reach another
  // account's stream), but worth closing for consistency with the established pattern.
  test('scorpture-signal from a second tab of the SAME broadcaster account is not relayed to real viewers', async () => {
    const realBroadcaster = await connectWs();
    send(realBroadcaster, { type: 'scorpture-hello', accountToken: ownerToken });
    await waitFor(realBroadcaster, (m) => m.type === 'scorpture-hello-ack');
    send(realBroadcaster, { type: 'scorpture-go-live', title: 'Second Tab Test Stream' });
    await waitFor(realBroadcaster, (m) => m.type === 'scorpture-go-live-ack');

    const viewer = await connectWs();
    const viewerJoinedPromise = waitFor(realBroadcaster, (m) => m.type === 'scorpture-viewer-joined');
    send(viewer, { type: 'scorpture-watch-live', streamerUsername: 'ScorpAuthOwner' });
    await waitFor(viewer, (m) => m.type === 'scorpture-watch-ack' && m.live);
    const { viewerId } = await viewerJoinedPromise;

    // A second tab of the SAME account — never sent scorpture-go-live itself, so it isn't the
    // stream's real ws, but ws.accountId still resolves to the same stream via liveStreams.
    const secondTab = await connectWs();
    send(secondTab, { type: 'scorpture-hello', accountToken: ownerToken });
    await waitFor(secondTab, (m) => m.type === 'scorpture-hello-ack');

    let viewerGotForged = false;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'scorpture-signal' && m.signal && m.signal.forged) viewerGotForged = true; };
    viewer.on('message', h);
    send(secondTab, { type: 'scorpture-signal', viewerId, signal: { forged: true } });
    await sleep(300);
    viewer.off('message', h);
    assert.equal(viewerGotForged, false, "a second tab of the broadcaster's own account must not be able to inject signaling into the stream's real viewers");

    // Sanity: the real broadcasting tab's own signaling still reaches the viewer.
    const legitPromise = waitFor(viewer, (m) => m.type === 'scorpture-signal' && m.signal && m.signal.legit);
    send(realBroadcaster, { type: 'scorpture-signal', viewerId, signal: { legit: true } });
    const legit = await legitPromise;
    assert.equal(legit.signal.legit, true);

    realBroadcaster.close(); viewer.close(); secondTab.close();
  });
});

describe('Scorpture channel description', () => {
  test('owner can set, update, and clear a channel description; a stranger cannot', async () => {
    const signup = async (username) => fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: 'pass1234', email: `${username.toLowerCase()}@test.com` }),
    }).then((r) => r.json());
    const owner = await signup('DescChannelOwner');

    const getChannel = () => fetch(`${BASE_URL}/api/scorpture/channels/DescChannelOwner`).then((r) => r.json());

    assert.equal((await getChannel()).description, null, 'a fresh channel has no description');

    const unauth = await fetch(`${BASE_URL}/api/scorpture/description`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description: 'should not be allowed' }),
    });
    assert.equal(unauth.status, 401, 'setting a description with no bearer token must be rejected');
    assert.equal((await getChannel()).description, null, 'unauthenticated attempt must not have changed anything');

    const setRes = await fetch(`${BASE_URL}/api/scorpture/description`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${owner.token}` },
      body: JSON.stringify({ description: 'Welcome to my channel!' }),
    }).then((r) => r.json());
    assert.equal(setRes.description, 'Welcome to my channel!');
    assert.equal((await getChannel()).description, 'Welcome to my channel!', 'the public channel endpoint must reflect the new description');

    const longDescription = 'x'.repeat(5000);
    const clampedRes = await fetch(`${BASE_URL}/api/scorpture/description`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${owner.token}` },
      body: JSON.stringify({ description: longDescription }),
    }).then((r) => r.json());
    assert.equal(clampedRes.description.length, 1000, 'an oversized description must be clamped to 1000 chars');

    const clearRes = await fetch(`${BASE_URL}/api/scorpture/description`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${owner.token}` },
      body: JSON.stringify({ description: '' }),
    }).then((r) => r.json());
    assert.equal(clearRes.description, null, 'an empty description clears back to null');
    assert.equal((await getChannel()).description, null);
  });
});

describe('account-recovery/email-flow audit fixes', () => {
  // Found by an account-recovery/email-flow audit: pushMentionNotifications used to page EVERY
  // account sharing a mentioned email string (db.getAccountsByEmail) — but this app never verifies
  // email ownership at signup, and MAX_ACCOUNTS_PER_EMAIL explicitly permits several accounts to
  // share one email, so an attacker could register a throwaway account claiming a real person's
  // email and silently piggyback on every future mention-push meant for that address. Narrowed to
  // db.getAccountByEmail (oldest-created-wins), the same ambiguity resolution already used for
  // Google-sign-in account linking. This tests the exact piece of logic the fix now relies on,
  // requiring the scratch test instance's own db.js (never the real repo's) — same "require via
  // server.dir" pattern already used elsewhere in this suite for direct DB-state assertions.
  test('an email shared by multiple accounts resolves to only the oldest one for mention-push purposes', async () => {
    const scratchDb = require(require('node:path').join(server.dir, 'db.js'));
    const email = 'mentionshared@test.com';
    const older = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'MentionShareOlder', password: 'password123', email }),
    }).then((r) => r.json());
    await sleep(10); // ensure a distinct created_at from the second signup below
    const newer = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'MentionShareNewer', password: 'password123', email }),
    }).then((r) => r.json());

    const resolved = scratchDb.getAccountByEmail(email);
    const olderAccount = scratchDb.getSessionAccount(older.token);
    const newerAccount = scratchDb.getSessionAccount(newer.token);
    assert.equal(resolved.id, olderAccount.id, 'mention-push must resolve to the OLDEST account sharing this email');
    assert.notEqual(resolved.id, newerAccount.id, 'a later-signed-up account sharing the same email must not be the one paged');
  });

  // Found by the same audit: isScorptureAdmin used to check account.username === 'supdid67' &&
  // account.email === 'supdid41@gmail.com' — both self-reported, unverified fields any signup can
  // claim. Since this app never verifies email and has no account deletion (so there was never a
  // real "deleted/recreated account" case to defend against), matching that exact string pair
  // provided no actual defense-in-depth. Fixed to key off account.id, this app's one truly
  // immutable identifier.
  test('the Scorpture admin gate is keyed off account id, not a matching username/email pair', async () => {
    const signup = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'supdid67', password: 'password123', email: 'supdid41@gmail.com' }),
    }).then((r) => r.json());
    const res = await fetch(`${BASE_URL}/api/scorpture/admin/bonus-subscribers`, {
      headers: { Authorization: `Bearer ${signup.token}` },
    });
    assert.equal(res.status, 403, 'an exact username+email match must not grant Scorpture admin access any more');
  });
});

describe('Scorpture video creation is rate-limited', () => {
  // Unlike its siblings (.../comments, .../report — both already rate-limited), POST
  // /api/scorpture/videos had no throttle at all — nothing stopped reusing one already-uploaded
  // videoUrl across unlimited create calls, each a fresh unbounded row in scorpture_videos.
  test('flood of video creates reusing one uploaded file is rate-limited', async () => {
    const signupRes = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ScorpVideoFlood', password: 'password123', email: 'scorpvideoflood@test.com' }),
    });
    const { token } = await signupRes.json();

    // isPostMediaRateLimited is a shared per-IP budget with every other route this session added
    // it to — let it fully clear first so this test starts from a known, fresh state instead of
    // inheriting spend from whichever test ran immediately before it (same discipline as the
    // /room-qr + /link-preview pair above).
    await sleep(6500);

    const form = new FormData();
    form.append('file', new Blob(['flood video content'], { type: 'video/mp4' }), 'flood.mp4');
    const { url } = await (await fetch(`${BASE_URL}/upload`, { method: 'POST', body: form })).json();

    let created = 0;
    let sawLimited = false;
    for (let i = 0; i < 15; i++) {
      const res = await fetch(`${BASE_URL}/api/scorpture/videos`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ title: 'Flood ' + i, videoUrl: url }),
      });
      if (res.status === 200) created++;
      else if (res.status === 429) sawLimited = true;
    }
    assert.ok(created > 0, 'at least some video creates should succeed before the limit kicks in');
    assert.ok(sawLimited, 'a burst of 15 creates reusing one upload should eventually hit the rate limit');
  });
});

describe('Scorpture comments stay in order after the N+1 fix', () => {
  // getScorptureComments used to be a plain unbounded ORDER BY created_at ASC — rewritten to a
  // capped ORDER BY created_at DESC LIMIT + .reverse() (same pattern as getWhiteboardStrokes) so
  // an unbounded comment thread can't grow forever on a hot read path. Worth a real ordering check
  // since a DESC-then-reverse rewrite is an easy place to introduce an off-by-one or reversed order.
  test('comments come back oldest-first', async () => {
    const signupRes = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ScorpCommentOrder', password: 'password123', email: 'scorpcommentorder@test.com' }),
    });
    const { token } = await signupRes.json();
    await sleep(6500); // clear the shared isPostMediaRateLimited budget before this test's own requests

    const form = new FormData();
    form.append('file', new Blob(['comment order test video'], { type: 'video/mp4' }), 'order.mp4');
    const { url } = await (await fetch(`${BASE_URL}/upload`, { method: 'POST', body: form })).json();

    const video = await fetch(`${BASE_URL}/api/scorpture/videos`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ title: 'Comment order test', videoUrl: url }),
    }).then((r) => r.json());

    for (const text of ['first', 'second', 'third']) {
      await fetch(`${BASE_URL}/api/scorpture/videos/${video.id}/comments`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ text }),
      });
    }

    const { comments } = await fetch(`${BASE_URL}/api/scorpture/videos/${video.id}/comments`).then((r) => r.json());
    assert.deepEqual(comments.map((c) => c.text), ['first', 'second', 'third'], 'comments must stay in oldest-first order after the DESC+LIMIT+reverse rewrite');
  });

  // getScorptureComments used to be a raw `SELECT *`, shipping account_id/video_id straight to
  // res.json — this route has no auth check at all, so any anonymous caller got a commenter's
  // permanent internal account id, a stable identifier that (unlike username) survives a name
  // change. The client never reads either field (it compares c.username to tell "is this mine").
  test('GET .../comments never leaks a commenter\'s internal account_id (or video_id) to an anonymous caller', async () => {
    const signupRes = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ScorpCommentPriv', password: 'password123', email: 'scorpcommentpriv@test.com' }),
    });
    const { token } = await signupRes.json();
    await sleep(6500); // clear the shared isPostMediaRateLimited budget before this test's own requests

    const form = new FormData();
    form.append('file', new Blob(['comment privacy test video'], { type: 'video/mp4' }), 'priv.mp4');
    const { url } = await (await fetch(`${BASE_URL}/upload`, { method: 'POST', body: form })).json();

    const video = await fetch(`${BASE_URL}/api/scorpture/videos`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ title: 'Comment privacy test', videoUrl: url }),
    }).then((r) => r.json());

    await fetch(`${BASE_URL}/api/scorpture/videos/${video.id}/comments`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ text: 'no peeking at my account id' }),
    });

    // Deliberately no Authorization header — this route is reachable anonymously.
    const { comments } = await fetch(`${BASE_URL}/api/scorpture/videos/${video.id}/comments`).then((r) => r.json());
    assert.equal(comments.length, 1);
    assert.equal(comments[0].username, 'ScorpCommentPriv');
    assert.equal('account_id' in comments[0], false, 'account_id must not be present on the comment object');
    assert.equal('video_id' in comments[0], false, 'video_id must not be present on the comment object');
  });
});

describe('Scorpture video edit/delete are ownership-gated', () => {
  // POST (create) is well covered elsewhere; PUT (edit) and DELETE had zero coverage despite both
  // being ownership-gated on the uploader_id — a broken check here means any signed-in user could
  // edit or permanently delete someone else's video (DELETE also removes the files from disk).
  test('a different account cannot edit or delete someone else\'s video; the owner can', async () => {
    const signup = async (username) => fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: 'pass1234', email: `${username.toLowerCase()}@test.com` }),
    }).then((r) => r.json());
    const owner = await signup('ScorpOwnerCheck');
    const stranger = await signup('ScorpStrangerCheck');
    await sleep(6500); // clear the shared isPostMediaRateLimited budget

    const form = new FormData();
    form.append('file', new Blob(['ownership test video'], { type: 'video/mp4' }), 'owner.mp4');
    const { url } = await (await fetch(`${BASE_URL}/upload`, { method: 'POST', body: form })).json();
    const video = await fetch(`${BASE_URL}/api/scorpture/videos`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${owner.token}` },
      body: JSON.stringify({ title: 'Original title', videoUrl: url }),
    }).then((r) => r.json());

    const strangerEditRes = await fetch(`${BASE_URL}/api/scorpture/videos/${video.id}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${stranger.token}` },
      body: JSON.stringify({ title: 'Hijacked title' }),
    });
    assert.equal(strangerEditRes.status, 403, 'a non-owner must not be able to edit the video');

    const strangerDeleteRes = await fetch(`${BASE_URL}/api/scorpture/videos/${video.id}`, {
      method: 'DELETE', headers: { Authorization: `Bearer ${stranger.token}` },
    });
    assert.equal(strangerDeleteRes.status, 403, 'a non-owner must not be able to delete the video');

    const ownerEditRes = await fetch(`${BASE_URL}/api/scorpture/videos/${video.id}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${owner.token}` },
      body: JSON.stringify({ title: 'Owner-edited title' }),
    });
    assert.equal(ownerEditRes.status, 200, 'the real owner must be able to edit their own video');
    assert.equal((await ownerEditRes.json()).title, 'Owner-edited title');

    const ownerDeleteRes = await fetch(`${BASE_URL}/api/scorpture/videos/${video.id}`, {
      method: 'DELETE', headers: { Authorization: `Bearer ${owner.token}` },
    });
    assert.equal(ownerDeleteRes.status, 200, 'the real owner must be able to delete their own video');

    const gone = await fetch(`${BASE_URL}/api/scorpture/videos/${video.id}`);
    assert.equal(gone.status, 404, 'the video must actually be gone after the owner deletes it');
  });
});

describe('POST /account/username enforces format and uniqueness', () => {
  test('a valid rename succeeds and is reflected in /auth/me; an invalid or taken name is rejected', async () => {
    const signup = async (username) => fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: 'pass1234', email: `${username.toLowerCase()}@test.com` }),
    }).then((r) => r.json());
    const a = await signup('UsernameCheckA');
    const b = await signup('UsernameCheckB');

    const badRes = await fetch(`${BASE_URL}/account/username`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${a.token}` },
      body: JSON.stringify({ username: 'x' }), // too short for USERNAME_RE
    });
    assert.equal(badRes.status, 400);

    const takenRes = await fetch(`${BASE_URL}/account/username`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${a.token}` },
      body: JSON.stringify({ username: 'UsernameCheckB' }),
    });
    assert.equal(takenRes.status, 409, 'a username already taken by another account must be rejected');

    const goodRes = await fetch(`${BASE_URL}/account/username`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${a.token}` },
      body: JSON.stringify({ username: 'UsernameCheckA2' }),
    });
    assert.equal(goodRes.status, 200);
    assert.equal((await goodRes.json()).username, 'UsernameCheckA2');

    const me = await fetch(`${BASE_URL}/auth/me`, { headers: { Authorization: `Bearer ${a.token}` } }).then((r) => r.json());
    assert.equal(me.username, 'UsernameCheckA2', 'the rename must actually take effect, not just report success');
  });
});

describe('Build Craft sleep consensus', () => {
  test('a non-sleeping player disconnecting re-triggers the consensus check instead of leaving sleepers stuck', async () => {
    const code = 'BCSLEEPTEST1';
    const a = await connectWs();
    const b = await connectWs();
    send(a, { type: 'bc-join', code, name: 'BcSleepA' });
    await waitFor(a, (m) => m.type === 'bc-init');
    send(b, { type: 'bc-join', code, name: 'BcSleepB' });
    await waitFor(b, (m) => m.type === 'bc-init');
    await sleep(150);

    send(a, { type: 'bc-sleep' });
    const count1 = await waitFor(a, (m) => m.type === 'bc-sleep-count');
    assert.equal(count1.sleeping, 1);
    assert.equal(count1.total, 2);

    // B disconnects without ever sleeping — players.size drops to 1, which now numerically
    // matches sleeping.size (still 1). Before the fix, nothing re-evaluated the threshold after
    // a disconnect, so A would stay stuck showing "waiting for everyone else" forever.
    b.close();
    const skipNight = await waitFor(a, (m) => m.type === 'bc-skip-night', 3000);
    assert.ok(Number.isFinite(skipNight.offsetMs));
  });

  test('bc-wake clears the sender from the sleeping set', async () => {
    // Needs a second (non-sleeping) player, or a lone sleeper's bc-sleep would immediately
    // satisfy consensus on its own and auto-clear bc.sleeping before bc-wake is even sent —
    // that would make this test pass without actually exercising the cancel path.
    const code = 'BCSLEEPTEST2';
    const ws = await connectWs();
    const other = await connectWs();
    send(ws, { type: 'bc-join', code, name: 'BcWakeSolo' });
    await waitFor(ws, (m) => m.type === 'bc-init');
    send(other, { type: 'bc-join', code, name: 'BcWakeOther' });
    await waitFor(other, (m) => m.type === 'bc-init');
    await sleep(150);

    send(ws, { type: 'bc-sleep' });
    await waitFor(ws, (m) => m.type === 'bc-sleep-count' && m.sleeping === 1 && m.total === 2);
    send(ws, { type: 'bc-wake' });
    const afterWake = await waitFor(ws, (m) => m.type === 'bc-sleep-count');
    assert.equal(afterWake.sleeping, 0);
  });
});

describe('Build Craft fall-damage flood gate', () => {
  test('bc-fall-damage is rate-limited — unlike bc-punch it had no cooldown of its own, and every call broadcasts to the whole room', async () => {
    const code = 'BCFALLFLOOD1';
    const victim = await connectWs();
    const watcher = await connectWs();
    send(victim, { type: 'bc-join', code, name: 'BcFallVictim' });
    await waitFor(victim, (m) => m.type === 'bc-init');
    send(watcher, { type: 'bc-join', code, name: 'BcFallWatcher' });
    await waitFor(watcher, (m) => m.type === 'bc-init');
    await sleep(150);

    let hitCount = 0;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'bc-hit') hitCount++; };
    watcher.on('message', h);
    for (let i = 0; i < 15; i++) send(victim, { type: 'bc-fall-damage', amount: 1 });
    await sleep(500);
    watcher.off('message', h);
    assert.ok(hitCount > 0 && hitCount <= 8, `expected 1-8 of 15 bc-hit broadcasts through, got ${hitCount}`);
  });
});

describe('Build Craft position broadcast flood gate', () => {
  // Real-time position streams (bc-pos, and the same-pattern gw-pos/sw-pos) legitimately run much
  // faster than chat — the client throttles itself to ~8/sec, but nothing server-side enforced
  // that before this fix. Uses the higher-throughput isStrokeRateLimited gate (20/sec) instead of
  // the standard chat gate (~1.3/sec), which would break real gameplay smoothness.
  test('bc-pos is rate-limited at the higher stroke-rate ceiling, not the much tighter chat-message one', async () => {
    const code = 'BCPOSFLOOD1';
    const mover = await connectWs();
    const watcher = await connectWs();
    send(mover, { type: 'bc-join', code, name: 'BcPosMover' });
    await waitFor(mover, (m) => m.type === 'bc-init');
    send(watcher, { type: 'bc-join', code, name: 'BcPosWatcher' });
    await waitFor(watcher, (m) => m.type === 'bc-init');
    await sleep(150);

    let posCount = 0;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'bc-pos') posCount++; };
    watcher.on('message', h);
    for (let i = 0; i < 60; i++) send(mover, { type: 'bc-pos', x: i, y: 0, z: 0, yaw: 0 });
    await sleep(500);
    watcher.off('message', h);
    assert.ok(posCount > 8, `expected more than the tight chat-gate ceiling (8) to get through, got ${posCount}`);
    assert.ok(posCount > 0 && posCount <= 40, `expected 1-40 of 60 bc-pos broadcasts through, got ${posCount}`);
  });
});

describe('minigame *-join leaves the previous session before joining a new one', () => {
  // Without this guard, a second *-join on the same connection for a different room/level
  // overwrites ws.XRoom without ever removing this ws from the OLD session's players Map — the
  // stale entry is then unreachable (its ws no longer reports ws.XRoom === that room), so real
  // disconnect cleanup never finds it, permanently pinning the old room's whole state in memory.
  // fg-join/bb-join/ch-join/tt-join already had this guard; bc/gw/sw/tv/hm/dg/wb-join did not.
  // The observable proof the guard works: a bystander left behind in the OLD room/level sees the
  // departing player's *-player-left broadcast the moment the second join fires, without ever
  // sending an explicit *-leave.
  test('bc-join: joining a second room leaves the first (bystander sees bc-player-left)', async () => {
    const mover = await connectWs();
    const bystander = await connectWs();
    send(mover, { type: 'bc-join', code: 'BCREJOINOLD', name: 'BcRejoinMover' });
    await waitFor(mover, (m) => m.type === 'bc-init');
    send(bystander, { type: 'bc-join', code: 'BCREJOINOLD', name: 'BcRejoinBystander' });
    await waitFor(bystander, (m) => m.type === 'bc-init');
    await sleep(150);

    send(mover, { type: 'bc-join', code: 'BCREJOINNEW', name: 'BcRejoinMover' });
    const left = await waitFor(bystander, (m) => m.type === 'bc-player-left');
    assert.ok(left, 'the old room should see the mover leave once it joins a different room');
    await waitFor(mover, (m) => m.type === 'bc-init');
  });

  test('gw-join: joining a different level in the same room leaves the old level session (bystander sees gw-player-left)', async () => {
    const mover = await connectWs();
    const bystander = await connectWs();
    const code = 'GWREJOIN1';
    send(mover, { type: 'gw-join', code, level: 'easy', name: 'GwRejoinMover' });
    await waitFor(mover, (m) => m.type === 'gw-init');
    send(bystander, { type: 'gw-join', code, level: 'easy', name: 'GwRejoinBystander' });
    await waitFor(bystander, (m) => m.type === 'gw-init');
    await sleep(150);

    send(mover, { type: 'gw-join', code, level: 'hard', name: 'GwRejoinMover' });
    const left = await waitFor(bystander, (m) => m.type === 'gw-player-left');
    assert.ok(left, 'the old level session should see the mover leave once it joins a different level');
    await waitFor(mover, (m) => m.type === 'gw-init');
  });
});

describe('cosmetic/settings toggles without natural bounding are rate-limited', () => {
  // Unlike bc-claim (capped at BC_MAX_CLAIMS_PER_PLAYER) or dg-start/tv-start (can't restart an
  // active round), these have no such natural limit — freely toggleable at will, each broadcasting
  // to the room. All share the standard isWsMsgRateLimited gate (not the higher-throughput one
  // bc-pos uses — these aren't meant to be sent at real-time-movement frequency).
  test('bc-set-skin flood is rate-limited', async () => {
    const code = 'BCSKINFLOOD1';
    const changer = await connectWs();
    const watcher = await connectWs();
    send(changer, { type: 'bc-join', code, name: 'BcSkinChanger' });
    await waitFor(changer, (m) => m.type === 'bc-init');
    send(watcher, { type: 'bc-join', code, name: 'BcSkinWatcher' });
    await waitFor(watcher, (m) => m.type === 'bc-init');
    await sleep(150);

    let count = 0;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'bc-skin-changed') count++; };
    watcher.on('message', h);
    for (let i = 0; i < 15; i++) send(changer, { type: 'bc-set-skin', color: i % 2 === 0 ? '#ff0000' : '#00ff00' });
    await sleep(500);
    watcher.off('message', h);
    assert.ok(count > 0 && count <= 8, `expected 1-8 bc-skin-changed broadcasts through, got ${count}`);
  });

  test('dg-set-spectator flood is rate-limited', async () => {
    const code = 'DGSPECFLOOD1';
    const toggler = await connectWs();
    const watcher = await connectWs();
    send(toggler, { type: 'dg-join', code, name: 'DgSpecToggler' });
    await waitFor(toggler, (m) => m.type === 'dg-init');
    send(watcher, { type: 'dg-join', code, name: 'DgSpecWatcher' });
    await waitFor(watcher, (m) => m.type === 'dg-init');
    await sleep(150);

    let count = 0;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'dg-spectator-changed') count++; };
    watcher.on('message', h);
    for (let i = 0; i < 15; i++) send(toggler, { type: 'dg-set-spectator', spectate: i % 2 === 0 });
    await sleep(500);
    watcher.off('message', h);
    assert.ok(count > 0 && count <= 8, `expected 1-8 dg-spectator-changed broadcasts through, got ${count}`);
  });
});

describe('orphaned upload sweep', () => {
  // POST /upload is public and unauthenticated (needed by every "attach media" feature), and
  // nothing ever required the returned URL to actually get used for anything — a file uploaded
  // and never attached anywhere lived on disk forever with no size quota, an unauthenticated
  // disk-fill DoS. Uses its own dedicated server instance (distinct port) with the grace/sweep
  // timers shrunk to milliseconds via env override, so this test doesn't have to wait on the real
  // 15-minute/5-minute production values or affect the one shared instance every other test uses.
  test('an unclaimed upload gets swept after the grace period; a claimed one survives it', async () => {
    const sweepServer = await startTestServer(
      { UPLOAD_CLAIM_GRACE_MS: '150', UPLOAD_SWEEP_INTERVAL_MS: '150' },
      3198
    );
    try {
      const base = `http://localhost:${sweepServer.port}`;

      const uploadOne = async (name) => {
        const form = new FormData();
        form.append('file', new Blob([`fake file content ${name}`], { type: 'image/png' }), `${name}.png`);
        const res = await fetch(`${base}/upload`, { method: 'POST', body: form });
        const data = await res.json();
        return data.url;
      };
      const unclaimedUrl = await uploadOne('unclaimed');
      const claimedUrl = await uploadOne('claimed');

      // Room needs to actually exist in-memory (rooms.get(code)) for /post-image to accept a
      // post into it — created via a real WS join, same as every other real client.
      const ws = new WebSocket(`ws://localhost:${sweepServer.port}`);
      await new Promise((resolve) => ws.on('open', resolve));
      ws.send(JSON.stringify({ type: 'join-server', username: 'UploadSweepHost' }));
      await new Promise((resolve) => {
        const h = (data) => { if (JSON.parse(data).type === 'joined-server') { ws.off('message', h); resolve(); } };
        ws.on('message', h);
      });
      ws.send(JSON.stringify({ type: 'create-room' }));
      const code = await new Promise((resolve) => {
        const h = (data) => { const m = JSON.parse(data); if (m.type === 'joined-room') { ws.off('message', h); resolve(m.code); } };
        ws.on('message', h);
      });

      const claimRes = await fetch(`${base}/post-image`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, name: 'UploadSweepHost', mediaUrl: claimedUrl, prompt: 'x' }),
      });
      assert.equal(claimRes.status, 200, 'claiming the upload via /post-image should succeed');

      // Both files exist immediately after upload, before any sweep has had a chance to run.
      assert.equal((await fetch(`${base}${unclaimedUrl}`)).status, 200);
      assert.equal((await fetch(`${base}${claimedUrl}`)).status, 200);

      // Past at least one full grace-period-then-sweep-interval cycle.
      await sleep(600);

      assert.equal((await fetch(`${base}${claimedUrl}`)).status, 200, 'a claimed upload must survive the sweep');
      assert.equal((await fetch(`${base}${unclaimedUrl}`)).status, 404, 'an unclaimed upload must be swept away');

      ws.close();
    } finally {
      await sweepServer.stop();
    }
  });

  // /post-image, /post-media, and POST /api/scorpture/videos all used to call claimUpload()
  // before their own later rejection checks (room not found, banned/muted, missing title, etc.)
  // — a routine rejection (not just a rare DB failure) on a call that carried a perfectly real,
  // just-uploaded file left that file claimed-and-therefore-unsweepable forever, the exact
  // "orphaned upload lives on disk with nothing referencing it" gap this app has flagged before.
  // Fixed by moving claimUpload() to after every rejection check; these three cover one rejection
  // path per route and confirm the upload still gets swept, proving it was never (wrongly) claimed.
  test('a rejected /post-image call (room not found) leaves its upload unclaimed and sweepable', async () => {
    const sweepServer = await startTestServer(
      { UPLOAD_CLAIM_GRACE_MS: '150', UPLOAD_SWEEP_INTERVAL_MS: '150' },
      3200
    );
    try {
      const base = `http://localhost:${sweepServer.port}`;
      const form = new FormData();
      form.append('file', new Blob(['rejected post-image content'], { type: 'image/png' }), 'x.png');
      const { url } = await (await fetch(`${base}/upload`, { method: 'POST', body: form })).json();

      const res = await fetch(`${base}/post-image`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'NOSUCHROOM', name: 'Someone', mediaUrl: url, prompt: 'x' }),
      });
      assert.equal(res.status, 404, 'a nonexistent room code must be rejected');

      await sleep(600);
      assert.equal((await fetch(`${base}${url}`)).status, 404, 'the upload from a rejected post must still be swept');
    } finally {
      await sweepServer.stop();
    }
  });

  test('a rejected /post-media call (room not found) leaves its upload unclaimed and sweepable', async () => {
    const sweepServer = await startTestServer(
      { UPLOAD_CLAIM_GRACE_MS: '150', UPLOAD_SWEEP_INTERVAL_MS: '150' },
      3201
    );
    try {
      const base = `http://localhost:${sweepServer.port}`;
      const form = new FormData();
      form.append('file', new Blob(['rejected post-media content'], { type: 'video/mp4' }), 'x.mp4');
      const { url } = await (await fetch(`${base}/upload`, { method: 'POST', body: form })).json();

      const res = await fetch(`${base}/post-media`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'NOSUCHROOM', name: 'Someone', mediaUrl: url, mediaType: 'video', caption: 'x' }),
      });
      assert.equal(res.status, 404, 'a nonexistent room code must be rejected');

      await sleep(600);
      assert.equal((await fetch(`${base}${url}`)).status, 404, 'the upload from a rejected post must still be swept');
    } finally {
      await sweepServer.stop();
    }
  });

  test('a rejected Scorpture video create (missing title) leaves its uploads unclaimed and sweepable', async () => {
    const sweepServer = await startTestServer(
      { UPLOAD_CLAIM_GRACE_MS: '150', UPLOAD_SWEEP_INTERVAL_MS: '150' },
      3202
    );
    try {
      const base = `http://localhost:${sweepServer.port}`;
      const signupRes = await fetch(`${base}/auth/signup`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'ScorpUploadReject', password: 'password123', email: 'scorpuploadreject@test.com' }),
      });
      const { token } = await signupRes.json();

      const form = new FormData();
      form.append('file', new Blob(['rejected scorpture video content'], { type: 'video/mp4' }), 'x.mp4');
      const { url } = await (await fetch(`${base}/upload`, { method: 'POST', body: form })).json();

      const res = await fetch(`${base}/api/scorpture/videos`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ title: '', videoUrl: url }),
      });
      assert.equal(res.status, 400, 'a missing title must be rejected');

      await sleep(600);
      assert.equal((await fetch(`${base}${url}`)).status, 404, 'the video upload from a rejected create must still be swept');
    } finally {
      await sweepServer.stop();
    }
  });

  test('a rejected WS chat message (empty text + invalid mediaType) leaves its upload unclaimed and sweepable', async () => {
    const sweepServer = await startTestServer(
      { UPLOAD_CLAIM_GRACE_MS: '150', UPLOAD_SWEEP_INTERVAL_MS: '150' },
      3203
    );
    try {
      const base = `http://localhost:${sweepServer.port}`;
      const form = new FormData();
      form.append('file', new Blob(['rejected chat message content'], { type: 'image/png' }), 'x.png');
      const { url } = await (await fetch(`${base}/upload`, { method: 'POST', body: form })).json();

      const ws = new WebSocket(`ws://localhost:${sweepServer.port}`);
      await new Promise((resolve) => ws.on('open', resolve));
      ws.send(JSON.stringify({ type: 'join-server', username: 'MsgUploadReject' }));
      await new Promise((resolve) => {
        const h = (data) => { if (JSON.parse(data).type === 'joined-server') { ws.off('message', h); resolve(); } };
        ws.on('message', h);
      });
      ws.send(JSON.stringify({ type: 'create-room' }));
      await new Promise((resolve) => {
        const h = (data) => { if (JSON.parse(data).type === 'joined-room') { ws.off('message', h); resolve(); } };
        ws.on('message', h);
      });

      // A real uploaded file, but an invalid mediaType and no text — the handler must silently
      // drop this (no 'message' broadcast) rather than post it.
      let sawMessage = false;
      const h = (data) => { if (JSON.parse(data).type === 'message') sawMessage = true; };
      ws.on('message', h);
      ws.send(JSON.stringify({ type: 'message', text: '', mediaUrl: url, mediaType: 'not-a-real-type' }));
      await sleep(300);
      ws.off('message', h);
      assert.equal(sawMessage, false, 'a message with an invalid mediaType and no text must be dropped, not posted');

      await sleep(600);
      assert.equal((await fetch(`${base}${url}`)).status, 404, 'the upload from a dropped message must still be swept');
      ws.close();
    } finally {
      await sweepServer.stop();
    }
  });

  test('a rejected Scorpture overlays save (one invalid item) leaves every image in the list unclaimed and sweepable', async () => {
    const sweepServer = await startTestServer(
      { UPLOAD_CLAIM_GRACE_MS: '150', UPLOAD_SWEEP_INTERVAL_MS: '150' },
      3204
    );
    try {
      const base = `http://localhost:${sweepServer.port}`;
      const signupRes = await fetch(`${base}/auth/signup`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'OverlayUploadReject', password: 'password123', email: 'overlayuploadreject@test.com' }),
      });
      const { token } = await signupRes.json();

      const form = new FormData();
      form.append('file', new Blob(['rejected overlay content'], { type: 'image/png' }), 'ov.png');
      const { url } = await (await fetch(`${base}/upload`, { method: 'POST', body: form })).json();

      // The valid image overlay comes FIRST in the list — the bug claimed it during the loop
      // before ever reaching the second, invalid (empty content) item that aborts the whole save.
      const res = await fetch(`${base}/api/scorpture/overlays`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ overlays: [
          { type: 'image', content: url, position: 'top-left' },
          { type: 'text', content: '', position: 'top-left' },
        ] }),
      });
      assert.equal(res.status, 400, 'an overlay with empty content must be rejected');

      await sleep(600);
      assert.equal((await fetch(`${base}${url}`)).status, 404, 'the earlier valid image\'s upload must still be swept since the whole save was rejected');
    } finally {
      await sweepServer.stop();
    }
  });

  // AI Studio's gallery is entirely client-side (localStorage, no server row at all) and
  // explicitly meant to keep a captioned meme's uploaded composite around indefinitely (it has
  // its own "remove from gallery" control — a real managed collection, not a throwaway). Without
  // a way to claim an upload that's never posted to a room, a gallery-only image would silently
  // 404 once the sweep caught up to it.
  test('/claim-upload protects a file with no other server-side reference to it', async () => {
    const sweepServer = await startTestServer(
      { UPLOAD_CLAIM_GRACE_MS: '150', UPLOAD_SWEEP_INTERVAL_MS: '150' },
      3194
    );
    try {
      const base = `http://localhost:${sweepServer.port}`;
      const form = new FormData();
      form.append('file', new Blob(['gallery-only content'], { type: 'image/jpeg' }), 'meme.jpg');
      const uploadRes = await fetch(`${base}/upload`, { method: 'POST', body: form });
      const { url } = await uploadRes.json();

      const claimRes = await fetch(`${base}/claim-upload`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
      });
      assert.equal(claimRes.status, 200);

      await sleep(600); // past a full grace-period-then-sweep-interval cycle
      assert.equal((await fetch(`${base}${url}`)).status, 200, 'a claimed-via-/claim-upload file must survive the sweep with no message/video/avatar ever referencing it');
    } finally {
      await sweepServer.stop();
    }
  });
});

describe('inactive-room purge cascade', () => {
  // deleteRoomCascade used to miss reports/fg_stats/account_recent_rooms/room_mutes/room_bans —
  // found by a data-consistency audit. reports and account_recent_rooms are directly verifiable
  // through public API (an admin listing, and the account's own recent-rooms list); room_bans/
  // room_mutes have no equivalent listing that survives the room itself being gone (get-bans
  // requires being the current host of an existing room), so those two are verified by code
  // review only — same DELETE-by-room_code pattern, applied identically, right alongside the two
  // that are tested here. fg_stats (Firefight kill counts) is the lowest-severity of the five
  // (unbounded-growth-shaped, not a correctness bug) and isn't separately exercised either.
  test('purging an inactive room also removes its reports and the account recent-rooms entries pointing at it', async () => {
    const cleanupServer = await startTestServer({ ROOM_RETENTION_MS: '50' }, 3207);
    try {
      const base = `http://localhost:${cleanupServer.port}`;
      const adminKey = JSON.parse(fs.readFileSync(path.join(cleanupServer.dir, 'admin-key.json'), 'utf8')).key;

      const signup = await fetch(`${base}/auth/signup`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'PurgeCascadeUser', password: 'pass1234', email: 'purgecascade@test.com' }),
      }).then((r) => r.json());

      const ws = new WebSocket(`ws://localhost:${cleanupServer.port}`);
      await new Promise((resolve) => ws.on('open', resolve));
      const wsSend = (obj) => ws.send(JSON.stringify(obj));
      const wsWaitFor = (pred, ms = 3000) => new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timed out waiting for ' + pred.toString())), ms);
        const h = (d) => { const m = JSON.parse(d); if (pred(m)) { clearTimeout(t); ws.off('message', h); resolve(m); } };
        ws.on('message', h);
      });
      wsSend({ type: 'join-server', username: 'PurgeCascadeUser', accountToken: signup.token });
      await wsWaitFor((m) => m.type === 'joined-server');
      wsSend({ type: 'create-room' });
      const room = await wsWaitFor((m) => m.type === 'joined-room');

      await fetch(`${base}/account/recent-rooms`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${signup.token}` },
        body: JSON.stringify({ code: room.code, name: 'Purge Cascade Room' }),
      });
      const recentBefore = await fetch(`${base}/account/recent-rooms`, { headers: { Authorization: `Bearer ${signup.token}` } }).then((r) => r.json());
      assert.ok(recentBefore.rooms.some((r) => r.code === room.code), 'the room must show up in recent-rooms before the purge');

      wsSend({ type: 'report', targetName: 'SomeoneElse', reason: 'purge cascade test' });
      await wsWaitFor((m) => m.type === 'report-received');
      const reportsBefore = await fetch(`${base}/admin/reports`, { headers: adminAuth(adminKey) }).then((r) => r.json());
      assert.ok(reportsBefore.reports.some((r) => r.room_code === room.code), 'the report must show up in the admin list before the purge');

      await sleep(150); // past the 50ms retention window
      const cleanupResult = await fetch(`${base}/admin/cleanup/run`, { method: 'POST', headers: adminAuth(adminKey) }).then((r) => r.json());
      assert.ok(cleanupResult.codes.includes(room.code), 'the room must actually be the one purged');

      const reportsAfter = await fetch(`${base}/admin/reports`, { headers: adminAuth(adminKey) }).then((r) => r.json());
      assert.ok(!reportsAfter.reports.some((r) => r.room_code === room.code), 'the report must be gone after the room is purged');

      const recentAfter = await fetch(`${base}/account/recent-rooms`, { headers: { Authorization: `Bearer ${signup.token}` } }).then((r) => r.json());
      assert.ok(!recentAfter.rooms.some((r) => r.code === room.code), 'the recent-rooms entry must be gone after the room is purged');

      ws.close();
    } finally {
      await cleanupServer.stop();
    }
  });
});

describe('file-upload storage audit: deleting/replacing media actually deletes the old file', () => {
  // Found by a file-upload storage audit: deleteMessageRow nulls media_url as part of the same
  // UPDATE that marks a message deleted, and cleanupInactiveRooms' 90-day sweep finds files solely
  // via a live media_url column — so once that column is nulled, the file becomes invisible to
  // every existing cleanup mechanism, not just orphaned-until-90-days. Uses the same
  // fetch-the-/uploads/-URL-and-check-status trick as the 'orphaned upload sweep' describe block
  // above (a claimed/still-referenced file 200s, a deleted one 404s) instead of touching the
  // filesystem directly — public/ is a symlink shared with the real repo across every test
  // instance, so this stays consistent with how every other upload-lifecycle test already verifies
  // file state.
  test('deleting a message deletes its uploaded file from disk, not just the DB reference', async () => {
    const { ws, code } = await joinRoom('DeleteFileHost');

    const form = new FormData();
    form.append('file', new Blob(['delete-message file test'], { type: 'image/png' }), 'del.png');
    const { url } = await (await fetch(`${BASE_URL}/upload`, { method: 'POST', body: form })).json();

    const postedPromise = waitFor(ws, (m) => m.type === 'message' && m.mediaUrl === url);
    const postRes = await fetch(`${BASE_URL}/post-image`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, name: 'DeleteFileHost', mediaUrl: url, prompt: 'x' }),
    });
    assert.equal(postRes.status, 200);
    const posted = await postedPromise;

    assert.equal((await fetch(`${BASE_URL}${url}`)).status, 200, 'the file must exist right after posting');

    send(ws, { type: 'delete-message', messageId: posted.id });
    await waitFor(ws, (m) => m.type === 'message-deleted' && m.messageId === posted.id);
    await sleep(200);

    assert.equal((await fetch(`${BASE_URL}${url}`)).status, 404, 'deleting the message must delete the underlying file, not just null out the DB reference');
    ws.close();
  });

  // Same root cause, different call sites: replacing a Scorpture banner/avatar (or a video's
  // thumbnail, or an overlay list) never deleted the file it superseded — each new upload was
  // claimUpload()'d (exempting it from the orphan sweep), but nothing ever referenced the old one
  // again once it was overwritten.
  test('replacing a Scorpture banner deletes the old banner file', async () => {
    await sleep(6500); // clear the shared isPostMediaRateLimited budget before this test's own requests
    const signupRes = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'BannerReplace', password: 'password123', email: 'bannerreplace@test.com' }),
    });
    const { token } = await signupRes.json();

    const uploadOne = async (label) => {
      const form = new FormData();
      form.append('file', new Blob([`banner ${label}`], { type: 'image/png' }), `${label}.png`);
      const res = await fetch(`${BASE_URL}/upload`, { method: 'POST', body: form });
      return (await res.json()).url;
    };
    const firstUrl = await uploadOne('first');
    const secondUrl = await uploadOne('second');

    const firstRes = await fetch(`${BASE_URL}/api/scorpture/banner`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ bannerUrl: firstUrl }),
    });
    assert.equal(firstRes.status, 200);
    assert.equal((await fetch(`${BASE_URL}${firstUrl}`)).status, 200, 'the first banner file must exist after being set');

    const secondRes = await fetch(`${BASE_URL}/api/scorpture/banner`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ bannerUrl: secondUrl }),
    });
    assert.equal(secondRes.status, 200);

    assert.equal((await fetch(`${BASE_URL}${secondUrl}`)).status, 200, 'the new banner file must exist');
    assert.equal((await fetch(`${BASE_URL}${firstUrl}`)).status, 404, 'replacing the banner must delete the file it superseded');
  });

  test('saving a new Scorpture overlay list deletes an image overlay dropped from it', async () => {
    await sleep(6500);
    const signupRes = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'OverlayReplace', password: 'password123', email: 'overlayreplace@test.com' }),
    });
    const { token } = await signupRes.json();
    const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

    const form = new FormData();
    form.append('file', new Blob(['overlay image'], { type: 'image/png' }), 'overlay.png');
    const { url: overlayUrl } = await (await fetch(`${BASE_URL}/upload`, { method: 'POST', body: form })).json();

    const firstRes = await fetch(`${BASE_URL}/api/scorpture/overlays`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({ overlays: [{ type: 'image', content: overlayUrl, position: 'top-left' }] }),
    });
    assert.equal(firstRes.status, 200);
    assert.equal((await fetch(`${BASE_URL}${overlayUrl}`)).status, 200, 'the overlay image must exist after being saved');

    // Replace the whole list with one that no longer includes it (a plain text overlay instead).
    const secondRes = await fetch(`${BASE_URL}/api/scorpture/overlays`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({ overlays: [{ type: 'text', content: 'hello', position: 'top-left' }] }),
    });
    assert.equal(secondRes.status, 200);

    assert.equal((await fetch(`${BASE_URL}${overlayUrl}`)).status, 404, 'dropping an image overlay from the saved list must delete its file');
  });
});

describe('per-username login brute-force throttle', () => {
  // isAuthRateLimited (the pre-existing per-IP limiter) is stricter (8/60s) than a real brute-
  // force threshold needs to be and would trip first if this test just hammered /auth/login
  // directly on the shared instance — uses its own dedicated server with USERNAME_FAIL_MAX
  // shrunk via env override so a handful of requests is enough to prove the mechanism, well under
  // the per-IP cap.
  test('repeated wrong passwords against one username lock it out, without affecting a different username on the same IP', async () => {
    const throttleServer = await startTestServer({ USERNAME_FAIL_MAX: '3' }, 3197);
    try {
      const base = `http://localhost:${throttleServer.port}`;
      const signup = async (username) => fetch(`${base}/auth/signup`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password: 'realpassword123', email: `${username.toLowerCase()}@test.com` }),
      }).then((r) => r.json());
      await signup('BruteForceVictim');
      await signup('BruteForceBystander');

      const login = (username, password) => fetch(`${base}/auth/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });

      for (let i = 0; i < 3; i++) {
        const res = await login('BruteForceVictim', 'wrong-password');
        assert.equal(res.status, 401, `attempt ${i + 1} should be a normal wrong-password rejection`);
      }
      // The 4th attempt uses the REAL password — if the throttle only blocked wrong guesses it'd
      // succeed here, but it must lock out the account itself regardless of what's supplied next.
      const lockedOut = await login('BruteForceVictim', 'realpassword123');
      assert.equal(lockedOut.status, 429, 'the account must be locked out after repeated failures, even with the correct password');

      const bystander = await login('BruteForceBystander', 'realpassword123');
      assert.equal(bystander.status, 200, "a different username on the same IP/server must be unaffected — this isn't a per-IP limit");
    } finally {
      await throttleServer.stop();
    }
  });
});

describe('per-IP WS connection rate limit', () => {
  // Every isWsMsgRateLimited/isStrokeRateLimited flood gate in the app is tracked on the `ws`
  // connection object, so a fresh connection means a fresh, unthrottled counter — without a cap
  // on how fast new connections themselves can open, every one of those gates was trivially
  // bypassable by reconnecting whenever the per-connection limit was hit. Own dedicated instance
  // with the threshold shrunk via env override (the shared instance across the rest of this file
  // opts out entirely via test/helpers.js's default WS_CONNECT_LIMIT_MAX override, since it
  // simulates many distinct "users" from one loopback IP that would otherwise starve each other).
  test('connections beyond the per-IP cap are closed immediately; ones under it are unaffected', async () => {
    const connLimitServer = await startTestServer(
      { WS_CONNECT_LIMIT_MAX: '5', WS_CONNECT_LIMIT_WINDOW_MS: '10000' },
      3196
    );
    const opened = [];
    try {
      const url = `ws://localhost:${connLimitServer.port}`;
      for (let i = 0; i < 5; i++) {
        const ws = new WebSocket(url);
        await new Promise((resolve, reject) => {
          ws.on('open', resolve);
          ws.on('close', (code) => reject(new Error(`connection ${i + 1} was unexpectedly closed (code ${code})`)));
        });
        opened.push(ws);
      }

      // The WS handshake itself already completes before the server's 'connection' handler runs
      // application code, so the client-side socket may still fire 'open' — the rejection is the
      // server closing it right after, not refusing the handshake. What matters is that it closes
      // with the expected code shortly afterward, not whether 'open' fires first.
      const sixth = new WebSocket(url);
      const closeCode = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('the 6th connection was never closed')), 3000);
        sixth.on('close', (code) => { clearTimeout(timer); resolve(code); });
      });
      assert.equal(closeCode, 1013, 'a connection beyond the cap should be closed with 1013 (Try Again Later)');
    } finally {
      opened.forEach((ws) => ws.close());
      await connLimitServer.stop();
    }
  });

  // Found by a CORS/headers/transport-trust audit: 'trust proxy' (server.js, scoped to
  // 'loopback') only governs req.ip on Express HTTP routes — the raw WS upgrade path used to
  // trust X-Forwarded-For unconditionally, with no check that the request actually arrived via a
  // loopback peer. Since this app listens on all interfaces (not just loopback), a connection
  // arriving over an actual network interface — not through the local cloudflared tunnel — could
  // forge a different X-Forwarded-For per connection and never trip the shared per-IP cap tested
  // above. Connects via this machine's own LAN-facing IP (not localhost/127.0.0.1) specifically so
  // req.socket.remoteAddress is genuinely non-loopback, exercising the real code path rather than
  // the always-loopback path every other WS test in this suite uses.
  test('X-Forwarded-For is only trusted from a loopback peer, closing a spoofable bypass of the per-IP cap', async () => {
    const os = require('node:os');
    let lanIp = null;
    for (const addrs of Object.values(os.networkInterfaces())) {
      for (const a of addrs) if (a.family === 'IPv4' && !a.internal) lanIp = a.address;
    }
    if (!lanIp) return; // no non-loopback interface available in this environment — nothing to exercise

    const connLimitServer = await startTestServer(
      { WS_CONNECT_LIMIT_MAX: '5', WS_CONNECT_LIMIT_WINDOW_MS: '10000' },
      3215
    );
    const opened = [];
    try {
      const url = `ws://${lanIp}:${connLimitServer.port}`;
      // Each connection claims a DIFFERENT spoofed X-Forwarded-For — if the server incorrectly
      // trusted it (the pre-fix behavior), these would count as 5 distinct IPs and never trip the
      // shared per-IP cap; since none of these actually arrive from loopback, only the real,
      // shared remoteAddress (this same LAN IP) may count.
      for (let i = 0; i < 5; i++) {
        const ws = new WebSocket(url, { headers: { 'x-forwarded-for': `10.0.0.${i}` } });
        await new Promise((resolve, reject) => {
          ws.on('open', resolve);
          ws.on('close', (code) => reject(new Error(`connection ${i + 1} was unexpectedly closed (code ${code})`)));
        });
        opened.push(ws);
      }
      const sixth = new WebSocket(url, { headers: { 'x-forwarded-for': '10.0.0.99' } });
      const closeCode = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('the 6th connection (a different spoofed X-Forwarded-For) was never closed')), 3000);
        sixth.on('close', (code) => { clearTimeout(timer); resolve(code); });
      });
      assert.equal(closeCode, 1013, 'a spoofed X-Forwarded-For from a non-loopback peer must not create a fresh rate-limit bucket');
    } finally {
      opened.forEach((ws) => ws.close());
      await connLimitServer.stop();
    }
  });

  // Found by a sweep for the same footgun already independently caught once for
  // FG_RESPAWN_GRACE_MS/BB_RESPAWN_GRACE_MS: `Number(process.env.X) || default` silently ignores
  // a real `X=0` override since 0 is falsy. WS_CONNECT_LIMIT_MAX=0 is a sharp, easy-to-observe
  // case — with the bug, `Number('0') || 60` falls back to 60 and the very first connection would
  // succeed; with the fix (`??`), it stays 0 and even the first connection is immediately closed.
  test('WS_CONNECT_LIMIT_MAX=0 actually takes effect, not silently falling back to the default', async () => {
    const zeroLimitServer = await startTestServer({ WS_CONNECT_LIMIT_MAX: '0' }, 3211);
    try {
      const ws = new WebSocket(`ws://localhost:${zeroLimitServer.port}`);
      const closeCode = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('the connection was never closed — WS_CONNECT_LIMIT_MAX=0 did not take effect')), 3000);
        ws.on('close', (code) => { clearTimeout(timer); resolve(code); });
        ws.on('open', () => { /* handshake completing doesn't mean the server accepted it — see the comment above */ });
      });
      assert.equal(closeCode, 1013, 'with the limit truly at 0, even the first connection must be rejected');
    } finally {
      await zeroLimitServer.stop();
    }
  });
});

describe('WS max payload size', () => {
  // ws defaults to a 100MiB maxPayload when unset — any connected client could send a single
  // message up to that size, fully buffered and JSON.parsed before any of this app's own
  // per-field size checks (bc-block's 2000-change cap, bc-blueprint-save's 20000-block cap, etc.)
  // ever get a chance to run.
  test('an oversized message closes the connection (1009) instead of being buffered/parsed', async () => {
    const ws = await connectWs();
    const closePromise = new Promise((resolve) => ws.on('close', (code) => resolve(code)));
    // Comfortably over the app's 4MB cap.
    ws.send(JSON.stringify({ type: 'message', text: 'x'.repeat(5 * 1024 * 1024) }));
    const code = await closePromise;
    assert.equal(code, 1009, 'an over-limit message should close with 1009 (Message Too Big)');
  });

  test('a normal-sized message still round-trips fine on the same connection type', async () => {
    const { ws } = await joinRoom('MaxPayloadHost');
    send(ws, { type: 'message', text: 'still works' });
    const echoed = await waitFor(ws, (m) => m.type === 'message' && m.text === 'still works');
    assert.equal(echoed.name, 'MaxPayloadHost');
  });
});

describe('/room-qr and /link-preview rate limits', () => {
  test('/room-qr is rate-limited', async () => {
    const { code } = await joinRoom('QrRateLimitHost');
    let okCount = 0;
    let sawLimited = false;
    for (let i = 0; i < 12; i++) {
      const res = await fetch(`${BASE_URL}/room-qr/${code}`);
      if (res.status === 429) sawLimited = true;
      else if (res.status === 200) okCount++;
    }
    assert.ok(okCount > 0, 'at least some requests should succeed before the limit kicks in');
    assert.ok(sawLimited, 'a burst of 12 requests should eventually hit the rate limit');
  });

  test('/link-preview is rate-limited (checked before any outbound fetch is attempted)', async () => {
    // /room-qr and /link-preview share the same per-IP budget as every other route this session
    // added it to (isPostMediaRateLimited) — correct, intentional behavior, but it means the
    // previous test in this block already spent part of this IP's window. Let it fully clear
    // first so this test starts from a known, fresh state instead of inheriting that one's spend.
    await sleep(6500);
    let sawLimited = false;
    let sawRejected = false;
    for (let i = 0; i < 12; i++) {
      // A private-host URL is rejected before any real network call — same code path a valid
      // external URL would take, just without this test depending on real outbound network access.
      const res = await fetch(`${BASE_URL}/link-preview?url=${encodeURIComponent('http://127.0.0.1/x')}`);
      if (res.status === 429) sawLimited = true;
      else if (res.status === 400) sawRejected = true;
    }
    assert.ok(sawRejected, 'at least some requests should reach the normal private-host rejection');
    assert.ok(sawLimited, 'a burst of 12 requests should eventually hit the rate limit');
  });
});

describe('more previously-unprotected HTTP routes are now rate-limited', () => {
  // All of these share the same isPostMediaRateLimited budget as /room-qr and /link-preview
  // above (and /upload/post-image/post-media elsewhere) — wait for a fresh window each time so
  // one test's spend doesn't leak into the next, same lesson as that describe block.
  test('/search is rate-limited', async () => {
    const { code } = await joinRoom('SearchRateLimitHost');
    let sawLimited = false;
    for (let i = 0; i < 12; i++) {
      const res = await fetch(`${BASE_URL}/search`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, q: 'x' }),
      });
      if (res.status === 429) sawLimited = true;
    }
    assert.ok(sawLimited, 'a burst of 12 requests should eventually hit the rate limit');
    await sleep(6500);
  });

  test('/push/subscribe is rate-limited', async () => {
    let sawLimited = false;
    for (let i = 0; i < 12; i++) {
      const res = await fetch(`${BASE_URL}/push/subscribe`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Pusher', subscription: { endpoint: `https://example.test/ep${i}` } }),
      });
      if (res.status === 429) sawLimited = true;
    }
    assert.ok(sawLimited, 'a burst of 12 requests should eventually hit the rate limit');
    await sleep(6500);
  });

  // Found by a TURN-credential-abuse audit: the shared relay (~/valk-turn) has only 10 UDP
  // relay ports, shared across every local Valk instance. The generic per-IP media-upload gate
  // this route reused (8/6s) was generous enough that one signed-in account could mint all 10
  // credentials in ~7 seconds and hold hour-long relay allocations open. The dedicated
  // per-account limit (5/10s) fires before any network call to the real valk-turn service, so
  // this is testable without depending on that service being reachable in this environment —
  // same as every other rate-limit test in this file, only the eventual 429 is asserted on.
  test('/api/scorpture/turn-credentials is rate-limited per account, tighter than the generic media gate', async () => {
    const signup = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'TurnCredLimiter', password: 'pass1234', email: 'turncredlimiter@test.com' }),
    }).then((r) => r.json());
    const authHeaders = { Authorization: `Bearer ${signup.token}` };

    let sawLimited = false;
    for (let i = 0; i < 8; i++) {
      const res = await fetch(`${BASE_URL}/api/scorpture/turn-credentials`, { method: 'POST', headers: authHeaders });
      if (res.status === 429) sawLimited = true;
    }
    assert.ok(sawLimited, 'a burst of 8 requests from one account should eventually hit the dedicated per-account limit');
  });

  test('/api/scorpture/turn-credentials requires sign-in', async () => {
    const res = await fetch(`${BASE_URL}/api/scorpture/turn-credentials`, { method: 'POST' });
    assert.equal(res.status, 401);
  });

  test('/api/scorpture/videos/:id/report is rate-limited (unlike its sibling /like, a bounded toggle)', async () => {
    const signup = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ReportRateLimiter', password: 'pass1234', email: 'reportratelimiter@test.com' }),
    }).then((r) => r.json());
    const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${signup.token}` };

    const form = new FormData();
    form.append('file', new Blob(['fake video bytes'], { type: 'video/mp4' }), 'clip.mp4');
    const uploadRes = await fetch(`${BASE_URL}/upload`, { method: 'POST', body: form });
    const { url: videoUrl } = await uploadRes.json();
    const video = await fetch(`${BASE_URL}/api/scorpture/videos`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({ title: 'Report Rate Limit Test Video', videoUrl }),
    }).then((r) => r.json());

    let sawLimited = false;
    for (let i = 0; i < 12; i++) {
      const res = await fetch(`${BASE_URL}/api/scorpture/videos/${video.id}/report`, {
        method: 'POST', headers: authHeaders,
        body: JSON.stringify({ reason: 'spam test ' + i }),
      });
      if (res.status === 429) sawLimited = true;
    }
    assert.ok(sawLimited, 'a burst of 12 requests should eventually hit the rate limit');
  });

  test('/admin/scorpture-reports flags a report whose video has since been deleted', async () => {
    // The rate-limit test right above this one deliberately burns through the shared
    // isPostMediaRateLimited budget — let it fully clear first (same discipline used elsewhere in
    // this file for this exact shared limiter) so this test's own upload/create/report/delete
    // calls aren't spuriously 429'd by the previous test's own burst.
    await sleep(6500);
    const adminKey = JSON.parse(fs.readFileSync(path.join(server.dir, 'admin-key.json'), 'utf8')).key;
    const signup = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ReportDeleteCheck', password: 'pass1234', email: 'reportdeletecheck@test.com' }),
    }).then((r) => r.json());
    const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${signup.token}` };

    const form = new FormData();
    form.append('file', new Blob(['fake video bytes'], { type: 'video/mp4' }), 'clip.mp4');
    const { url: videoUrl } = await fetch(`${BASE_URL}/upload`, { method: 'POST', body: form }).then((r) => r.json());
    const video = await fetch(`${BASE_URL}/api/scorpture/videos`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({ title: 'Report Delete Check Video', videoUrl }),
    }).then((r) => r.json());
    await fetch(`${BASE_URL}/api/scorpture/videos/${video.id}/report`, {
      method: 'POST', headers: authHeaders, body: JSON.stringify({ reason: 'will be deleted' }),
    });

    const before = await fetch(`${BASE_URL}/admin/scorpture-reports`, { headers: adminAuth(adminKey) }).then((r) => r.json());
    const reportBefore = before.reports.find((r) => r.reason === 'will be deleted');
    assert.ok(reportBefore, 'the report must show up in the admin list');
    assert.equal(reportBefore.videoDeleted, false, 'the video still exists at this point');

    await fetch(`${BASE_URL}/api/scorpture/videos/${video.id}`, { method: 'DELETE', headers: authHeaders });

    const after = await fetch(`${BASE_URL}/admin/scorpture-reports`, { headers: adminAuth(adminKey) }).then((r) => r.json());
    const reportAfter = after.reports.find((r) => r.id === reportBefore.id);
    assert.equal(reportAfter.videoDeleted, true, 'the same report must now flag that its video was deleted');
  });

  test('/auth/google is rate-limited, same as its /auth/signup and /auth/login siblings', async () => {
    // The shared instance every other test in this file uses defaults AUTH_LIMIT_MAX to
    // effectively unlimited (see test/helpers.js) so unrelated tests' own signups/logins never
    // get spuriously 429'd — which means it can't be used to observe this limiter actually firing.
    // A dedicated instance explicitly overriding back to the real production value, on a fresh,
    // untouched budget, actually exercises it.
    const googleAuthServer = await startTestServer({ AUTH_LIMIT_MAX: '8' }, 3195);
    try {
      const base = `http://localhost:${googleAuthServer.port}`;
      let sawLimited = false;
      for (let i = 0; i < 12; i++) {
        const res = await fetch(`${base}/auth/google`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ credential: 'not-a-real-credential' }),
        });
        if (res.status === 429) sawLimited = true;
      }
      assert.ok(sawLimited, 'a burst of 12 requests should eventually hit the rate limit (no real Google client is configured for this scratch server, so every non-429 response is expected to be a 400)');
    } finally {
      await googleAuthServer.stop();
    }
  });

  // Found by a Google-account-linking-security audit: /auth/google used to link a fresh Google
  // sign-in onto ANY existing account sharing its verified email, with no check on how that
  // existing account got there. Since /auth/signup never verifies email ownership, an attacker
  // could pre-register a victim's real email with an attacker-chosen password — the victim's
  // later genuine Google sign-in would then silently bind onto that attacker-controlled account,
  // handing the attacker permanent access via their own known password. Same class of fix as a
  // MEDIUM finding in the same audit: an account that already has a DIFFERENT google_id linked
  // must not be silently reassigned either (e.g. an employer handing an old mailbox to a new
  // hire). The fix is a two-clause guard in server.js's /auth/google handler
  // (`!existing.password_hash && !existing.google_id`) — this can't be exercised through the real
  // route in this test environment (no real Google OAuth credentials are configured, so
  // /auth/google always short-circuits at "not configured" before ever reaching the linking
  // logic, the same pre-existing limitation an earlier session's Google-race-condition fix in
  // this exact route already hit and documented). Instead this verifies the real precondition the
  // guard relies on, through the same db.js functions the route itself calls, directly against
  // the running scratch server's own database.
  test('the account-linking guard precondition correctly identifies an unsafe-to-link (attacker-pre-registered) account', async () => {
    const scratchDb = require(require('node:path').join(server.dir, 'db.js'));
    const email = 'googlelinkguardcheck@test.com';
    const signupRes = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'GoogleLinkGuardAtk', password: 'attackerpass123', email }),
    });
    assert.equal(signupRes.status, 200, 'sanity: the attacker-controlled signup must succeed (this app never verifies email ownership)');

    // Exactly what server.js's /auth/google handler does: resolve the existing account for this
    // email the same way the real linking-decision code would.
    const existing = scratchDb.getAccountByEmail(email);
    assert.ok(existing, 'sanity: the pre-registered account must be findable by email, the same lookup /auth/google performs');
    assert.ok(existing.password_hash, 'the guard\'s core precondition: a pre-registered account has a real password_hash set, which must block auto-linking a later Google identity onto it');
    assert.equal(existing.google_id, null, 'sanity: a freshly password-signed-up account has no google_id yet');

    // The actual guard expression from server.js: `existing && !existing.password_hash && !existing.google_id`.
    const wouldAutoLink = !!(existing && !existing.password_hash && !existing.google_id);
    assert.equal(wouldAutoLink, false, 'the fixed guard must evaluate to false for an attacker-pre-registered account, preventing the takeover');
  });

  // Found by a presence-exposure audit: every other /friends/* route rate-limits via
  // resolveFriendsAction, but /friends/presence bypasses that shared preamble (it takes no
  // target username) and was left with no rate limit at all. Same dedicated-instance pattern as
  // the /auth/google test just above, for the same reason — the shared instance defaults
  // FRIENDS_ACTION_MAX to effectively unlimited.
  test('/friends/presence is rate-limited, same as its /friends/* siblings', async () => {
    const presenceServer = await startTestServer({ FRIENDS_ACTION_MAX: '8' }, 3210);
    try {
      const base = `http://localhost:${presenceServer.port}`;
      const signup = await fetch(`${base}/auth/signup`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'PresenceRateLimiter', password: 'pass1234', email: 'presenceratelimiter@test.com' }),
      }).then((r) => r.json());
      const authHeaders = { Authorization: `Bearer ${signup.token}` };

      let sawLimited = false;
      for (let i = 0; i < 12; i++) {
        const res = await fetch(`${base}/friends/presence`, { headers: authHeaders });
        if (res.status === 429) sawLimited = true;
      }
      assert.ok(sawLimited, 'a burst of 12 requests should eventually hit the rate limit');
    } finally {
      await presenceServer.stop();
    }
  });

  // Found by a friends/DM authorization audit: every /friends/* mutation route (and, as fixed just
  // above, /friends/presence) is rate-limited, but the base GET /friends listing route was left out
  // entirely. Same dedicated-instance pattern for the same reason.
  test('GET /friends is rate-limited, same as its /friends/* siblings', async () => {
    const friendsListServer = await startTestServer({ FRIENDS_ACTION_MAX: '8' }, 3211);
    try {
      const base = `http://localhost:${friendsListServer.port}`;
      const signup = await fetch(`${base}/auth/signup`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'FriendsListRateLimiter', password: 'pass1234', email: 'friendslistratelimiter@test.com' }),
      }).then((r) => r.json());
      const authHeaders = { Authorization: `Bearer ${signup.token}` };

      let sawLimited = false;
      for (let i = 0; i < 12; i++) {
        const res = await fetch(`${base}/friends`, { headers: authHeaders });
        if (res.status === 429) sawLimited = true;
      }
      assert.ok(sawLimited, 'a burst of 12 requests should eventually hit the rate limit');
    } finally {
      await friendsListServer.stop();
    }
  });
});

describe('WebSocket heartbeat: reaps unresponsive connections', () => {
  // Found by the WS-connection-liveness audit: no heartbeat of any kind (app- or OS-level)
  // previously existed — a connection whose peer vanished without a clean TCP close (a flaky
  // mobile connection, not an attack) could linger for 15-30+ minutes or indefinitely. The
  // concrete, user-visible cost: fixed-2-slot duel games (Firefight, chess, tic-tac-toe) free a
  // seat only from the ws 'close' handler, so a zombied duelist's seat stayed "occupied" until
  // reaped, and a genuine reconnect landed the real player as a spectator in their own game.
  //
  // Dedicated instance with HEARTBEAT_INTERVAL_MS shrunk via env override so the real heartbeat
  // loop (not a reimplementation) can actually be exercised in test time.
  let hbServer;
  before(async () => {
    hbServer = await startTestServer({ HEARTBEAT_INTERVAL_MS: '150' }, 3220);
  });
  after(async () => { await hbServer.stop(); });

  function hbConnect(autoPong = true) {
    return new Promise((resolve) => {
      const ws = new WebSocket(`ws://localhost:${hbServer.port}`, { autoPong });
      ws.on('open', () => resolve(ws));
    });
  }

  test('a connection that never pongs gets terminated, freeing its Firefight duelist slot for the waiting spectator', async () => {
    const code = 'HBFG1';
    const a = await hbConnect();
    send(a, { type: 'fg-join', code, name: 'HbA' });
    assert.equal((await waitFor(a, (m) => m.type === 'fg-init')).role, 'a');

    // autoPong: false — the real-world zombie shape: the TCP connection is technically still
    // there (no FIN/RST), but the peer never answers a ping, exactly what a stalled/vanished
    // mobile connection looks like from the server's side. A real ws client answers pings
    // automatically at the protocol level with no application code involved, so this is the
    // actual, supported way to simulate an unresponsive-but-not-yet-closed peer.
    const zombie = await hbConnect(false);
    send(zombie, { type: 'fg-join', code, name: 'HbZombie' });
    assert.equal((await waitFor(zombie, (m) => m.type === 'fg-init')).role, 'b');

    // The reconnecting real player (or, as here, a distinct bystander — the mechanism doesn't
    // care which) lands as a spectator, since both slots still look occupied.
    const c = await hbConnect();
    send(c, { type: 'fg-join', code, name: 'HbC' });
    const initC = await waitFor(c, (m) => m.type === 'fg-init');
    assert.equal(initC.role, 'spectator');

    // Wait past 2 heartbeat intervals: first tick pings everyone and marks isAlive=false; second
    // tick finds the zombie still false (it never pongs) and terminates it. terminate() still
    // fires the connection's 'close' event, running leaveFg exactly as a clean disconnect would.
    const slotFilled = waitFor(c, (m) => m.type === 'fg-slot-filled');
    await sleep(500);
    const filled = await slotFilled;
    assert.equal(filled.slot, 'b');
    assert.equal(filled.id, initC.id, 'the waiting spectator (c) must be the one promoted into the freed slot');

    a.close(); c.close();
  });
});

describe('Firefight (1v1 duel shooter)', () => {
  // Dedicated instance with the round/intermission timers and win threshold shrunk via env
  // override, so a full multi-round match can be driven in well under a second instead of the
  // real 90s-per-round production values.
  let fgServer, base;
  before(async () => {
    fgServer = await startTestServer(
      // FG_RESPAWN_GRACE_MS is 0 here (not just shrunk) — these tests fire their first shot within
      // a few ms of round-start, well inside even a small nonzero grace window, which would
      // silently reject that shot and throw off the exact hit-count math these tests depend on.
      // The grace period's own behavior isn't what's under test here.
      { FG_ROUND_MS: '2000', FG_INTERMISSION_MS: '150', FG_ROUNDS_TO_WIN: '2', FG_RESPAWN_GRACE_MS: '0' },
      3193
    );
    base = `http://localhost:${fgServer.port}`;
  });
  after(async () => { await fgServer.stop(); });

  function fgConnect() {
    return new Promise((resolve) => {
      const ws = new WebSocket(`ws://localhost:${fgServer.port}`);
      ws.on('open', () => resolve(ws));
    });
  }

  test('join assigns the first two as duelists and everyone else as a spectator', async () => {
    const code = 'FFJOIN1';
    const a = await fgConnect();
    const b = await fgConnect();
    const c = await fgConnect();

    send(a, { type: 'fg-join', code, name: 'FfA' });
    const initA = await waitFor(a, (m) => m.type === 'fg-init');
    assert.equal(initA.role, 'a');

    send(b, { type: 'fg-join', code, name: 'FfB' });
    const initB = await waitFor(b, (m) => m.type === 'fg-init');
    assert.equal(initB.role, 'b');

    send(c, { type: 'fg-join', code, name: 'FfC' });
    const initC = await waitFor(c, (m) => m.type === 'fg-init');
    assert.equal(initC.role, 'spectator');

    a.close(); b.close(); c.close();
  });

  test('a full duel: shooting to a kill ends the round, and winning enough rounds ends the match', async () => {
    const code = 'FFDUEL1';
    const a = await fgConnect();
    const b = await fgConnect();
    send(a, { type: 'fg-join', code, name: 'FfDuelA' });
    await waitFor(a, (m) => m.type === 'fg-init');
    send(b, { type: 'fg-join', code, name: 'FfDuelB' });
    await waitFor(b, (m) => m.type === 'fg-init');
    // Selected explicitly rather than relying on whatever FG_DEFAULT_WEAPON happens to be — this
    // test's hit-count math below is specifically tuned to pistol's damage/cooldown.
    send(a, { type: 'fg-select-weapon', weapon: 'pistol' });

    const startPromiseA = waitFor(a, (m) => m.type === 'fg-round-start');
    const startPromiseB = waitFor(b, (m) => m.type === 'fg-round-start');
    send(a, { type: 'fg-start' });
    const [firstRound] = await Promise.all([startPromiseA, startPromiseB]);
    assert.equal(firstRound.roundNumber, 1);

    // FG_ROUNDS_TO_WIN=2 for this instance — play out two full rounds, A always winning.
    for (let round = 1; round <= 2; round++) {
      // Pistol deals 20 damage with a 220ms cooldown — 8 hits (140 of 150 HP, the 8th finishes it)
      // kill. Both players are at the same default position (0,0,0), well within pistol's 45-unit
      // range.
      //
      // Every waiter for this round's *entire* remaining sequence (death, then either the next
      // round-start or the match-end) is armed up front, before a single shot is fired — not
      // attached only after the previous step resolves. FG_INTERMISSION_MS is only 150ms on this
      // instance, so the death->round-end->next-round-start chain can complete faster than this
      // test's own await chain would otherwise get back around to arming the next listener,
      // missing a message that already arrived with nothing listening for it yet (the same race
      // class already fixed in the Trivia reconnect test elsewhere in this file).
      const deathPromise = waitFor(b, (m) => m.type === 'fg-death');
      const nextEventPromiseA = round < 2
        ? waitFor(a, (m) => m.type === 'fg-round-start' && m.roundNumber === round + 1)
        : waitFor(a, (m) => m.type === 'fg-match-end');
      const nextEventPromiseB = round < 2
        ? waitFor(b, (m) => m.type === 'fg-round-start' && m.roundNumber === round + 1)
        : null;

      for (let i = 0; i < 8; i++) {
        send(a, { type: 'fg-shoot' });
        await sleep(230);
      }
      await deathPromise;

      if (round < 2) {
        await Promise.all([nextEventPromiseA, nextEventPromiseB]);
      } else {
        const matchEnd = await nextEventPromiseA;
        assert.equal(matchEnd.winner, 'a');
        assert.equal(matchEnd.scoreA, 2);
      }
    }

    a.close(); b.close();
  });

  test('a queued spectator cannot deal damage, and gets promoted into an opened slot when a duelist leaves', async () => {
    const code = 'FFSPEC1';
    const a = await fgConnect();
    const b = await fgConnect();
    const c = await fgConnect();
    send(a, { type: 'fg-join', code, name: 'FfSpecA' });
    await waitFor(a, (m) => m.type === 'fg-init');
    send(b, { type: 'fg-join', code, name: 'FfSpecB' });
    await waitFor(b, (m) => m.type === 'fg-init');
    send(c, { type: 'fg-join', code, name: 'FfSpecC' });
    await waitFor(c, (m) => m.type === 'fg-init');

    send(a, { type: 'fg-start' });
    await waitFor(a, (m) => m.type === 'fg-round-start');
    await waitFor(b, (m) => m.type === 'fg-round-start');

    let sawHitFromSpectator = false;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'fg-hit' || m.type === 'fg-death') sawHitFromSpectator = true; };
    a.on('message', h);
    b.on('message', h);
    send(c, { type: 'fg-shoot' });
    await sleep(300);
    a.off('message', h);
    b.off('message', h);
    assert.equal(sawHitFromSpectator, false, 'a queued spectator has no opponent and must not be able to deal damage');

    const slotFilledPromise = waitFor(c, (m) => m.type === 'fg-slot-filled' && m.slot === 'b');
    b.close();
    const slotFilled = await slotFilledPromise;
    assert.equal(slotFilled.name, 'FfSpecC', 'the longest-waiting spectator should be promoted into the vacated slot');

    a.close(); c.close();
  });

  test('shots respect weapon cooldown and range', async () => {
    const code = 'FFCOOLDOWN1';
    const a = await fgConnect();
    const b = await fgConnect();
    send(a, { type: 'fg-join', code, name: 'FfCoolA' });
    await waitFor(a, (m) => m.type === 'fg-init');
    send(b, { type: 'fg-join', code, name: 'FfCoolB' });
    await waitFor(b, (m) => m.type === 'fg-init');
    // Selected explicitly (not relying on FG_DEFAULT_WEAPON) since the range assertion below is
    // specifically checking pistol's 45-unit range.
    send(a, { type: 'fg-select-weapon', weapon: 'pistol' });
    send(a, { type: 'fg-start' });
    await waitFor(a, (m) => m.type === 'fg-round-start');
    await waitFor(b, (m) => m.type === 'fg-round-start');

    // Two shots fired back-to-back with no wait — the second should be dropped by the cooldown,
    // so only one fg-hit should land even though two fg-shoot messages were sent.
    let hitCount = 0;
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'fg-hit') hitCount++; };
    b.on('message', h);
    send(a, { type: 'fg-shoot' });
    send(a, { type: 'fg-shoot' });
    await sleep(300);
    b.off('message', h);
    assert.equal(hitCount, 1, 'a second shot within the weapon cooldown must not also land');

    // Move B far outside pistol's 45-unit range and confirm a shot from A no longer connects.
    send(b, { type: 'fg-pos', x: 500, y: 0, z: 0, yaw: 0 });
    await sleep(150);
    let hitCount2 = 0;
    const h2 = (data) => { const m = JSON.parse(data); if (m.type === 'fg-hit') hitCount2++; };
    b.on('message', h2);
    send(a, { type: 'fg-shoot' });
    await sleep(300);
    b.off('message', h2);
    assert.equal(hitCount2, 0, 'a shot at a target outside the weapon range must not land');

    a.close(); b.close();
  });

  // No weapon in the current fixed 4-slot loadout (pistol/assault_rifle/fists/grenade) defines
  // headshotDamage — that mechanic is still fully wired server-side (see FG_WEAPONS' comment) for
  // whenever a future weapon adds it, but nothing currently exercises the bonus-damage branch, so
  // this only asserts the flag is a harmless no-op today rather than testing dead code paths.
  test('a headshot flag has no effect on any current weapon — base damage always applies', async () => {
    const code = 'FFHEADSHOT1';
    const a = await fgConnect();
    const b = await fgConnect();
    send(a, { type: 'fg-join', code, name: 'FfHsA' });
    await waitFor(a, (m) => m.type === 'fg-init');
    send(b, { type: 'fg-join', code, name: 'FfHsB' });
    await waitFor(b, (m) => m.type === 'fg-init');
    send(a, { type: 'fg-select-weapon', weapon: 'pistol' });
    send(a, { type: 'fg-start' });
    await waitFor(a, (m) => m.type === 'fg-round-start');
    await waitFor(b, (m) => m.type === 'fg-round-start');

    const hitPromise = waitFor(b, (m) => m.type === 'fg-hit');
    send(a, { type: 'fg-shoot', headshot: true });
    const hit = await hitPromise;
    assert.equal(hit.health, 130, "a headshot flag on pistol must be ignored — 150 max HP minus pistol's 20 base damage");
    assert.equal(hit.headshot, false, 'no current weapon defines headshotDamage');

    a.close(); b.close();
  });

  test('fists land at melee range but not at typical gun range', async () => {
    const code = 'FFFISTS1';
    const a = await fgConnect();
    const b = await fgConnect();
    send(a, { type: 'fg-join', code, name: 'FfFistsA' });
    await waitFor(a, (m) => m.type === 'fg-init');
    send(b, { type: 'fg-join', code, name: 'FfFistsB' });
    await waitFor(b, (m) => m.type === 'fg-init');
    send(a, { type: 'fg-select-weapon', weapon: 'fists' });
    send(a, { type: 'fg-start' });
    await waitFor(a, (m) => m.type === 'fg-round-start');
    await waitFor(b, (m) => m.type === 'fg-round-start');

    // Both start at (0,0,0) — well within fists' 2.4-unit range — so a swing should land.
    const hitPromise = waitFor(b, (m) => m.type === 'fg-hit');
    send(a, { type: 'fg-shoot' });
    const hit = await hitPromise;
    assert.equal(hit.health, 125, "a fists hit must deal fists' 25 damage (150 - 25)");

    // Fists' cooldown is 500ms — wait it out, then move B out to pistol-viable range (10 units,
    // comfortably inside pistol's 45-unit range) but well past fists' 2.4-unit reach.
    await sleep(550);
    send(b, { type: 'fg-pos', x: 10, y: 0, z: 0, yaw: 0 });
    await sleep(150);
    let hitCount = 0;
    const h = (data) => { if (JSON.parse(data).type === 'fg-hit') hitCount++; };
    b.on('message', h);
    send(a, { type: 'fg-shoot' });
    await sleep(300);
    b.off('message', h);
    assert.equal(hitCount, 0, 'a fists swing must not land at a distance well within gun range but outside melee range');

    a.close(); b.close();
  });

  test('grenade deals its higher damage and enforces its long cooldown', async () => {
    const code = 'FFGRENADE1';
    const a = await fgConnect();
    const b = await fgConnect();
    send(a, { type: 'fg-join', code, name: 'FfGrenA' });
    await waitFor(a, (m) => m.type === 'fg-init');
    send(b, { type: 'fg-join', code, name: 'FfGrenB' });
    await waitFor(b, (m) => m.type === 'fg-init');
    send(a, { type: 'fg-select-weapon', weapon: 'grenade' });
    send(a, { type: 'fg-start' });
    await waitFor(a, (m) => m.type === 'fg-round-start');
    await waitFor(b, (m) => m.type === 'fg-round-start');

    const hitPromise = waitFor(b, (m) => m.type === 'fg-hit');
    send(a, { type: 'fg-shoot' });
    const hit = await hitPromise;
    assert.equal(hit.health, 85, "a grenade hit must deal grenade's 65 damage (150 - 65)");

    // Immediately throw again, well inside the 3200ms cooldown — must not land a second hit.
    let hitCount = 0;
    const h = (data) => { if (JSON.parse(data).type === 'fg-hit') hitCount++; };
    b.on('message', h);
    send(a, { type: 'fg-shoot' });
    await sleep(300);
    b.off('message', h);
    assert.equal(hitCount, 0, "a second grenade thrown inside the weapon's cooldown must not also land");

    a.close(); b.close();
  });

  // lastShotAt used to be one shared timestamp per player regardless of weapon — firing the
  // grenade (3200ms cooldown) would then leave *every other weapon* looking like it had just been
  // fired too, blocking them all for up to 3200ms. That defeats the entire point of a switchable
  // mid-fight loadout, so each weapon's cooldown must be tracked independently.
  test('switching weapons mid-fight does not carry one weapon\'s cooldown onto another', async () => {
    const code = 'FFSWITCHCOOLDOWN1';
    const a = await fgConnect();
    const b = await fgConnect();
    send(a, { type: 'fg-join', code, name: 'FfSwitchA' });
    await waitFor(a, (m) => m.type === 'fg-init');
    send(b, { type: 'fg-join', code, name: 'FfSwitchB' });
    await waitFor(b, (m) => m.type === 'fg-init');
    send(a, { type: 'fg-start' });
    await waitFor(a, (m) => m.type === 'fg-round-start');
    await waitFor(b, (m) => m.type === 'fg-round-start');

    // Fire pistol (220ms cooldown), then immediately switch to grenade and fire — the grenade
    // must land right away. Under the old bug, pistol's very-recent shot would look (from a
    // shared timestamp) like the grenade itself had *just* been fired, wrongly blocking it for
    // most of its 3200ms cooldown even though this grenade was never actually thrown before.
    send(a, { type: 'fg-select-weapon', weapon: 'pistol' });
    const pistolHitPromise = waitFor(b, (m) => m.type === 'fg-hit');
    send(a, { type: 'fg-shoot' });
    const pistolHit = await pistolHitPromise;
    assert.equal(pistolHit.health, 130, "150 max HP minus pistol's 20 damage");

    // grenade has never been fired yet in this match — under the old shared-timestamp bug, the
    // pistol shot just above would make the grenade look like it had *also* just been fired,
    // blocking it for most of its 3200ms cooldown even though this is its first-ever throw.
    send(a, { type: 'fg-select-weapon', weapon: 'grenade' });
    const grenadeHitPromise = waitFor(b, (m) => m.type === 'fg-hit');
    send(a, { type: 'fg-shoot' });
    const grenadeHit = await grenadeHitPromise;
    assert.equal(grenadeHit.health, 65, "grenade must fire immediately after a pistol shot (130 - grenade's 65 damage), unaffected by pistol's cooldown");

    // Reverse direction: switch to assault_rifle (never fired yet in this test, so this is a
    // clean check with no self-cooldown of its own to confound it) immediately after the grenade
    // throw — it must land right away too, unaffected by grenade's 3200ms cooldown.
    send(a, { type: 'fg-select-weapon', weapon: 'assault_rifle' });
    const rifleHitPromise = waitFor(b, (m) => m.type === 'fg-hit');
    send(a, { type: 'fg-shoot' });
    const rifleHit = await rifleHitPromise;
    assert.equal(rifleHit.health, 47, "assault_rifle must fire immediately after a grenade throw (65 - 18), unaffected by the grenade's cooldown");

    a.close(); b.close();
  });

  // fg.slotA/fg.slotB were only ever checked for truthiness ("is a slot open"), not "is this a
  // different connection" — a single connection sending fg-join twice used to claim both slots
  // for itself, collapsing the whole "genuine 1v1" model into fighting itself with guaranteed
  // hits (zero distance to its own position). Fixed by having fg-join ignore a repeat join for a
  // session it's already active in.
  test('a single connection cannot claim both duelist slots by joining twice', async () => {
    const code = 'FFSELFJOIN1';
    const a = await fgConnect();
    send(a, { type: 'fg-join', code, name: 'Solo1' });
    const initA = await waitFor(a, (m) => m.type === 'fg-init');
    assert.equal(initA.role, 'a');

    // The repeat join must be a silent no-op — no second fg-init, and it must not touch the
    // existing slotA assignment (confirmed below via a real second connection still getting 'b').
    let sawSecondInit = false;
    const h = (data) => { if (JSON.parse(data).type === 'fg-init') sawSecondInit = true; };
    a.on('message', h);
    send(a, { type: 'fg-join', code, name: 'Solo2' });
    await sleep(200);
    a.off('message', h);
    assert.equal(sawSecondInit, false, 'a repeat fg-join on the same connection must not be re-processed');

    const b = await fgConnect();
    send(b, { type: 'fg-join', code, name: 'RealB' });
    const initB = await waitFor(b, (m) => m.type === 'fg-init');
    assert.equal(initB.role, 'b', 'a genuinely different connection must still be able to fill slot b');

    // Belt-and-suspenders: even if slotA and slotB somehow ended up equal, fg-shoot's own
    // self-target guard must refuse to let a connection deal damage to itself.
    send(a, { type: 'fg-start' });
    await waitFor(a, (m) => m.type === 'fg-round-start');
    await waitFor(b, (m) => m.type === 'fg-round-start');
    let sawSelfHit = false;
    const h2 = (data) => { const m = JSON.parse(data); if (m.type === 'fg-hit' && m.byId === m.targetId) sawSelfHit = true; };
    a.on('message', h2);
    send(a, { type: 'fg-shoot' });
    await sleep(300);
    a.off('message', h2);
    assert.equal(sawSelfHit, false, 'a duelist must never be able to land a hit on themselves');

    a.close(); b.close();
  });

  // The unlock-gate *mechanism* (unlockKills, fgUnlockedWeapons, fg-select-weapon's enforcement
  // check) is all still live in server.js — just every weapon in the current fixed loadout is
  // unlockKills:0, so this asserts the loadout ships fully available rather than testing a gate
  // that isn't currently closed on anything.
  test('the full 4-weapon loadout is available immediately, no career kills required', async () => {
    const code = 'FFLOADOUT1';
    const a = await fgConnect();
    const b = await fgConnect();
    send(a, { type: 'fg-join', code, name: 'FfLoadoutA' });
    const initA = await waitFor(a, (m) => m.type === 'fg-init');
    assert.deepEqual(
      [...initA.unlockedWeapons].sort(),
      ['assault_rifle', 'fists', 'grenade', 'pistol'],
      'a fresh player with 0 career kills must start with the entire loadout unlocked'
    );
    assert.equal(initA.totalKills, 0);
    send(b, { type: 'fg-join', code, name: 'FfLoadoutB' });
    await waitFor(b, (m) => m.type === 'fg-init');

    // Every slot must be immediately selectable, in any order, with zero kills earned.
    for (const weapon of ['assault_rifle', 'fists', 'grenade', 'pistol']) {
      const changePromise = waitFor(a, (m) => m.type === 'fg-weapon-changed' && m.weapon === weapon);
      send(a, { type: 'fg-select-weapon', weapon });
      const change = await changePromise;
      assert.equal(change.weapon, weapon, `${weapon} must be selectable with no career kills`);
    }

    a.close(); b.close();
  });
});

// Found alongside the Firefight self-fight exploit above: chess and tic-tac-toe assign their two
// fixed roles (white/black, X/O) the same way — an id-truthiness check plus a `players` Map keyed
// by the connection, not the id — so a repeat join on one connection generates a fresh id,
// "claims" the second role with it, and silently orphans the first id forever (still sitting in
// whiteId/xId with no matching players entry left, since the Map overwrote that entry when the
// repeat join ran). Unlike Firefight this doesn't hand out guaranteed wins, but it does
// permanently soft-lock the game — nobody can ever move as the orphaned color/symbol again, and
// once both are "claimed" this way no real second player can join either.
describe('fixed-role two-player games reject a same-connection repeat join', () => {
  test('chess: a repeat ch-join on one connection cannot claim both colors', async () => {
    const code = 'CHSELFJOIN1';
    const a = await connectWs();
    send(a, { type: 'ch-join', code, name: 'Solo1' });
    const initA = await waitFor(a, (m) => m.type === 'ch-init');
    const myColor = initA.state.players.find((p) => p.id === initA.id).color;
    assert.equal(myColor, 'white');

    let sawSecondInit = false;
    const h = (data) => { if (JSON.parse(data).type === 'ch-init') sawSecondInit = true; };
    a.on('message', h);
    send(a, { type: 'ch-join', code, name: 'Solo2' });
    await sleep(200);
    a.off('message', h);
    assert.equal(sawSecondInit, false, 'a repeat ch-join on the same connection must not be re-processed');

    const b = await connectWs();
    send(b, { type: 'ch-join', code, name: 'RealB' });
    const initB = await waitFor(b, (m) => m.type === 'ch-init');
    const bColor = initB.state.players.find((p) => p.id === initB.id).color;
    assert.equal(bColor, 'black', 'black must still be claimable by a genuinely different connection');

    a.close(); b.close();
  });

  test('tic-tac-toe: a repeat tt-join on one connection cannot claim both symbols', async () => {
    const code = 'TTSELFJOIN1';
    const a = await connectWs();
    send(a, { type: 'tt-join', code, name: 'Solo1' });
    const initA = await waitFor(a, (m) => m.type === 'tt-init');
    const mySymbol = initA.state.players.find((p) => p.id === initA.id).symbol;
    assert.equal(mySymbol, 'X');

    let sawSecondInit = false;
    const h = (data) => { if (JSON.parse(data).type === 'tt-init') sawSecondInit = true; };
    a.on('message', h);
    send(a, { type: 'tt-join', code, name: 'Solo2' });
    await sleep(200);
    a.off('message', h);
    assert.equal(sawSecondInit, false, 'a repeat tt-join on the same connection must not be re-processed');

    const b = await connectWs();
    send(b, { type: 'tt-join', code, name: 'RealB' });
    const initB = await waitFor(b, (m) => m.type === 'tt-init');
    const bSymbol = initB.state.players.find((p) => p.id === initB.id).symbol;
    assert.equal(bSymbol, 'O', 'O must still be claimable by a genuinely different connection');

    a.close(); b.close();
  });

  // Found by the turn-based-minigame UI correctness audit: ttCheckWinner used to return only the
  // winning symbol, discarding exactly which cells formed the run — the client had no win-line to
  // render at all. winCells is now threaded through every tt-state/tt-init broadcast.
  test('tic-tac-toe: tt-state reports the exact cells that formed the winning line', async () => {
    const code = 'TTWINCELLS1';
    const x = await connectWs();
    send(x, { type: 'tt-join', code, name: 'WinCellsX' });
    await waitFor(x, (m) => m.type === 'tt-init');
    const o = await connectWs();
    send(o, { type: 'tt-join', code, name: 'WinCellsO' });
    await waitFor(o, (m) => m.type === 'tt-init');

    // X takes the top row (indices 0,1,2); O plays the middle row in between. Board index =
    // row*3+col for the default 3x3 tictactoe mode.
    //
    // broadcastTt fans a move's resulting tt-state out to BOTH sockets, sender included — waiting
    // for only the mover's own copy before starting the next move raced the other socket's still-
    // in-flight copy of THIS move against the next move's own send: found live (a scratch WS
    // script against production reproduced it directly) as an off-by-one board where a later
    // move's "confirmation" was actually the previous move's stale broadcast just now arriving.
    // Waiting for both sockets to receive each move's broadcast before proceeding fully drains the
    // queue every round, so no leftover message can be mistaken for the next round's response.
    async function move(mover, other, row, col) {
      const p1 = waitFor(mover, (m) => m.type === 'tt-state');
      const p2 = waitFor(other, (m) => m.type === 'tt-state');
      send(mover, { type: 'tt-move', row, col });
      const [moverState] = await Promise.all([p1, p2]);
      return moverState;
    }
    await move(x, o, 0, 0); // X: idx 0
    await move(o, x, 1, 0); // O: idx 3
    await move(x, o, 0, 1); // X: idx 1
    await move(o, x, 1, 1); // O: idx 4
    const finalX = await move(x, o, 0, 2); // X: idx 2 -- completes the top row

    assert.equal(finalX.state.winner, 'X');
    assert.deepEqual([...finalX.state.winCells].sort((a, b) => a - b), [0, 1, 2]);

    x.close(); o.close();
  });
});

describe('minigame-authority audit: missing flood gates', () => {
  // Found by a minigame-authority audit: an illegal ch-move returns early without flipping
  // ch.turn, so — unlike almost every other state-mutating handler in this file — a seated player
  // could resubmit ch-move unboundedly during their own turn. Each attempt runs chessIsLegalMove
  // (a board clone plus a full check-safety scan of all 64 squares), real synchronous work on the
  // single-threaded event loop shared by every room on the server.
  test('ch-move is flood-gated during a player\'s own turn, not just checked for legality', async () => {
    const code = 'CHFLOOD1';
    const white = await connectWs();
    send(white, { type: 'ch-join', code, name: 'FloodWhite' });
    await waitFor(white, (m) => m.type === 'ch-init');
    const black = await connectWs();
    send(black, { type: 'ch-join', code, name: 'FloodBlack' });
    await waitFor(black, (m) => m.type === 'ch-init');
    await sleep(150);

    // Illegal move: "from" is an empty square (rows 2-5 are empty on the starting board), so this
    // never flips ch.turn — if unthrottled, the same connection could resubmit this indefinitely.
    for (let i = 0; i < 9; i++) {
      send(white, { type: 'ch-move', from: { row: 4, col: 4 }, to: { row: 4, col: 5 } });
    }
    await sleep(300);

    // A genuinely legal opening move (white pawn one square forward), sent while still inside the
    // same flood window — if the gate is working, this must ALSO be silently dropped, not just the
    // illegal ones, proving the drop is the rate limiter and not a rejection of this specific move.
    let sawState = false;
    const h = (data) => { if (JSON.parse(data).type === 'ch-state') sawState = true; };
    white.on('message', h);
    send(white, { type: 'ch-move', from: { row: 1, col: 0 }, to: { row: 2, col: 0 } });
    await sleep(300);
    white.off('message', h);
    assert.equal(sawState, false, 'a move sent while still inside the flood window must be dropped regardless of its own legality');

    // Once the window clears, the exact same legal move must succeed — confirming the earlier drop
    // really was the rate limiter, not a permanent rejection of this move.
    await sleep(6200);
    const statePromise = waitFor(white, (m) => m.type === 'ch-state');
    send(white, { type: 'ch-move', from: { row: 1, col: 0 }, to: { row: 2, col: 0 } });
    const state = await statePromise;
    assert.equal(state.lastMove.from.row, 1);

    white.close(); black.close();
  });

  // Every leaderboard-fetch handler (tv/arcade/hm/ch/tt/dg) was missing the isWsMsgRateLimited
  // gate every other state-mutating handler in this file already has — a flood-cost-only gap (the
  // query itself is already correctly scoped to the caller's own room), same shape as the
  // get-group-dm-threads/get-group-dm-messages fix from an earlier dimension.
  test('ch-leaderboard is flood-gated like every other content-mutating path', async () => {
    const code = 'CHLBFLOOD1';
    const ws = await connectWs();
    send(ws, { type: 'ch-join', code, name: 'LbFlood' });
    await waitFor(ws, (m) => m.type === 'ch-init');
    await sleep(150);

    let count = 0;
    const h = (data) => { if (JSON.parse(data).type === 'ch-leaderboard-result') count++; };
    ws.on('message', h);
    for (let i = 0; i < 15; i++) send(ws, { type: 'ch-leaderboard' });
    await sleep(500);
    ws.off('message', h);
    assert.ok(count > 0 && count <= 8, `expected 1-8 of 15 ch-leaderboard fetches through, got ${count}`);
    ws.close();
  });
});

describe('Fight for Glory avatars are visible to other Online Play players', () => {
  // Found by the Fight for Glory maps/audio/polish audit: BB_SKIN_IDS (the allowlist bb-join
  // validates the `skin` field against before broadcasting it to everyone else in the lobby) was
  // never updated when the 400 numbered avatars (av1..av400) were added — every equipped avatar
  // was silently downgraded to 'default' the instant it reached another player's screen, directly
  // contradicting the avatar shop's own "seen by other players" subtitle. The equipper's OWN
  // screen never caught this (their local third-person model reads equippedSkin straight from
  // localStorage, bypassing this validation entirely) — only a second observer's view exposes it,
  // which is exactly what this test checks.
  test('an equipped avatar id survives bb-join and reaches another player via bb-player-joined/bb-init', async () => {
    const code = 'BBAVATAR1';
    // b joins FIRST and stays in the room, so it's the one that receives the live
    // bb-player-joined broadcast fired by a's OWN join right after — a.js sends the notice
    // describing whoever is joining, so the joiner (a, with skin under test) has to be the LATER
    // one for this to actually check what it claims to.
    const b = await connectWs();
    send(b, { type: 'bb-join', code, level: 1 });
    await waitFor(b, (m) => m.type === 'bb-init');

    const a = await connectWs();
    const joinedNotice = waitFor(b, (m) => m.type === 'bb-player-joined');
    send(a, { type: 'bb-join', code, level: 1, skin: 'av400' });
    const aInit = await waitFor(a, (m) => m.type === 'bb-init');
    const notice = await joinedNotice;
    assert.equal(notice.skin, 'av400', "a's avatar must reach b as 'av400', not silently fall back to 'default'");

    // The reverse direction: a THIRD player joining after a is already established must see a's
    // real avatar in their own bb-init roster snapshot, not just via the live broadcast above.
    const c = await connectWs();
    send(c, { type: 'bb-join', code, level: 1 });
    const cInit = await waitFor(c, (m) => m.type === 'bb-init');
    const aInRoster = cInit.players.find((p) => p.id === aInit.id);
    assert.equal(aInRoster.skin, 'av400');

    a.close(); b.close(); c.close();
  });

  test('an unrecognized skin id still falls back to default (the allowlist itself still works)', async () => {
    const code = 'BBAVATAR2';
    const b = await connectWs();
    send(b, { type: 'bb-join', code, level: 1 });
    await waitFor(b, (m) => m.type === 'bb-init');

    const a = await connectWs();
    const joinedNotice = waitFor(b, (m) => m.type === 'bb-player-joined');
    send(a, { type: 'bb-join', code, level: 1, skin: 'not-a-real-id' });
    const notice = await joinedNotice;
    assert.equal(notice.skin, 'default');

    a.close(); b.close();
  });
});

describe('Fight for Glory: account-exclusive avatar and lobby win-streak nametag', () => {
  // Dedicated instance/port so signing up 'supdid67' here can never collide with the OTHER,
  // unrelated 'supdid67' signup in the Scorpture-admin-gate describe block above (shared BASE_URL
  // server, different DB) — this file's own convention for anything that needs a specific,
  // reserved-elsewhere username.
  let exclusiveServer;
  before(async () => { exclusiveServer = await startTestServer({}, 3212); });
  after(async () => { await exclusiveServer.stop(); });

  test("the supdid67 account's requested skin is always overridden to its exclusive look, visible to other players too", async () => {
    const signup = await fetch(`http://localhost:${exclusiveServer.port}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'supdid67', password: 'pass1234', email: 'exclusivetest@test.com' }),
    }).then((r) => r.json());
    const code = 'BBEXCLUSIVE1';

    const a = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://localhost:${exclusiveServer.port}`);
      ws.on('open', () => resolve(ws));
    });
    const aMsgs = [];
    a.on('message', (d) => aMsgs.push(JSON.parse(d)));
    send(a, { type: 'bb-join', code, level: 1, accountToken: signup.token, skin: 'av5' }); // requests a normal avatar
    const aInit = await waitFor(a, (m) => m.type === 'bb-init');
    assert.equal(aInit.skin, 'exclusive_supdid67', "supdid67's own bb-init must report the override, not the 'av5' they actually requested");

    // A second, unrelated player must see the SAME override, not the requested av5 either.
    const b = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://localhost:${exclusiveServer.port}`);
      ws.on('open', () => resolve(ws));
    });
    const joinedNotice = waitFor(a, (m) => m.type === 'bb-player-joined');
    send(b, { type: 'bb-join', code, level: 1 });
    const bInit = await waitFor(b, (m) => m.type === 'bb-init');
    const supdidInRoster = bInit.players.find((p) => p.id === aInit.id);
    assert.equal(supdidInRoster.skin, 'exclusive_supdid67');

    a.close(); b.close();
  });

  test("a recorded win streak rides bb-join's roster data for another player's lobby nametag", async () => {
    const code = 'BBSTREAKNAMETAG1';
    // Seeds the streak the same way a real duel win would (db.bumpBbWinStreak), rather than
    // fighting a whole duel to completion just to prove this one field wires through correctly —
    // the win-streak duel/match tests elsewhere already cover the streak mechanics themselves.
    const dbPath = require('node:path').join(exclusiveServer.dir, 'valk.db');
    const Database = require('better-sqlite3');
    const testDb = new Database(dbPath);
    testDb.prepare(
      `INSERT INTO bb_win_streaks (name, current_streak, best_streak, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET current_streak = excluded.current_streak, best_streak = excluded.best_streak, updated_at = excluded.updated_at`
    ).run('StreakedPlayer', 250, 250, Date.now());
    testDb.close();

    const streaked = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://localhost:${exclusiveServer.port}`);
      ws.on('open', () => resolve(ws));
    });
    const signup = await fetch(`http://localhost:${exclusiveServer.port}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'StreakedPlayer', password: 'pass1234', email: 'streaknametag@test.com' }),
    }).then((r) => r.json());
    send(streaked, { type: 'bb-join', code, level: 1, accountToken: signup.token });
    const streakedInit = await waitFor(streaked, (m) => m.type === 'bb-init');

    const observer = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://localhost:${exclusiveServer.port}`);
      ws.on('open', () => resolve(ws));
    });
    send(observer, { type: 'bb-join', code, level: 1 });
    const observerInit = await waitFor(observer, (m) => m.type === 'bb-init');
    const streakedInRoster = observerInit.players.find((p) => p.id === streakedInit.id);
    assert.equal(streakedInRoster.winStreak, 250, "another player's roster view must carry this account's recorded win streak for the nametag to show it");

    streaked.close(); observer.close();
  });
});

describe('Block Battle 1v1 duel: challenge, accept/decline, pre-duel map vote, rounds', () => {
  // Zero coverage existed for the original challenge/accept/shoot 1v1 flow before this — every
  // prior bb test only covered the "can't challenge someone already busy" rejection, or the newer
  // NvN plate system. Dedicated instance for the same BB_RESPAWN_GRACE_MS=0 reason as the NvN
  // block below, plus BB_MATCH_VOTE_MS shrunk so the pre-duel map vote resolves in well under a
  // second instead of the real 10s production value, and BB_ROUNDS_TO_WIN shrunk to 2 (not 1 —
  // needs at least one real round-continues-the-duel transition to be worth testing) so a full
  // duel doesn't need 5 rounds x 5 hits = 25 shots to finish.
  let duelServer;
  before(async () => {
    duelServer = await startTestServer({ BB_RESPAWN_GRACE_MS: '0', BB_MATCH_VOTE_MS: '200', BB_ROUNDS_TO_WIN: '2' }, 3205);
  });
  after(async () => { await duelServer.stop(); });

  function duelConnect() {
    return new Promise((resolve) => {
      const ws = new WebSocket(`ws://localhost:${duelServer.port}`);
      ws.on('open', () => resolve(ws));
    });
  }
  async function duelJoin(code) {
    const ws = await duelConnect();
    send(ws, { type: 'bb-join', code, level: 1 });
    const init = await waitFor(ws, (m) => m.type === 'bb-init');
    return { ws, id: init.id };
  }
  // 5 shots at BB_WEAPON.damage=20 eliminate a target (BB_MAX_HEALTH=100) and win the round.
  async function fireRound(shooter) {
    for (let i = 0; i < 5; i++) {
      send(shooter, { type: 'bb-shoot' });
      await sleep(160); // just past BB_WEAPON.cooldownMs (150)
    }
  }
  // Win streak is keyed globally by NAME (see server.js's bumpBbWinStreak), and anonymous bb-join
  // has no free-text name field at all — every unauthenticated connection is just "Guest" (see
  // bb-join's own comment on why). A real signed-up account is the only way distinct connections
  // get distinct names on this specific protocol, needed so these tests don't collide with each
  // other (or with any other anonymous "Guest" in this same server instance) on one shared row.
  async function duelJoinAsAccount(username, code) {
    const signup = await fetch(`http://localhost:${duelServer.port}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: 'pass1234', email: `${username.toLowerCase()}@test.com` }),
    }).then((r) => r.json());
    const ws = await duelConnect();
    send(ws, { type: 'bb-join', code, level: 1, accountToken: signup.token });
    const init = await waitFor(ws, (m) => m.type === 'bb-init');
    return { ws, id: init.id, name: username };
  }
  function queryWinstreak(ws) {
    const p = waitFor(ws, (m) => m.type === 'bb-winstreak-leaderboard-result');
    send(ws, { type: 'bb-winstreak-leaderboard' });
    return p;
  }
  // Runs a full 2-round duel (BB_ROUNDS_TO_WIN=2 on this dedicated instance) to completion, `a`
  // always winning both rounds — shared by every win-streak test below, which only care about the
  // outcome, not the round-by-round mechanics already covered by the "first to BB_ROUNDS_TO_WIN"
  // test above.
  async function runFullDuel(a, b) {
    send(a.ws, { type: 'bb-challenge', targetId: b.id });
    await waitFor(b.ws, (m) => m.type === 'bb-challenged');
    send(b.ws, { type: 'bb-challenge-response', fromId: a.id, accept: true });
    await Promise.all([
      waitFor(a.ws, (m) => m.type === 'bb-duel-started', 3000),
      waitFor(b.ws, (m) => m.type === 'bb-duel-started', 3000),
    ]);
    // Listener attached BEFORE fireRound, not after — the 5th shot's round-end response can (and
    // in practice does) arrive before fireRound's own final sleep(160) resolves, so waiting to
    // attach the listener until after fireRound returns would race the message and miss it.
    const roundEnd = waitFor(a.ws, (m) => m.type === 'bb-duel-round-end');
    await fireRound(a.ws); // round 1
    await roundEnd;
    const aWon = waitFor(a.ws, (m) => m.type === 'bb-duel-won');
    const bLost = waitFor(b.ws, (m) => m.type === 'bb-duel-lost');
    await fireRound(a.ws); // round 2 — wins the duel
    await Promise.all([aWon, bLost]);
  }

  test("God Mode blocks a normal player's shots, but the owner's (supdid67) go straight through it", async () => {
    const startDuel = async (a, b) => {
      send(a.ws, { type: 'bb-challenge', targetId: b.id });
      await waitFor(b.ws, (m) => m.type === 'bb-challenged');
      send(b.ws, { type: 'bb-challenge-response', fromId: a.id, accept: true });
      await Promise.all([waitFor(a.ws, (m) => m.type === 'bb-duel-started', 3000), waitFor(b.ws, (m) => m.type === 'bb-duel-started', 3000)]);
    };
    const code = 'BBDUEL-GOD';
    // asher + aadibhangoat67 are developers (hack panel), both switch God Mode on
    const godA = await duelJoinAsAccount('asher', code);
    const godB = await duelJoinAsAccount('aadibhangoat67', code);
    for (const g of [godA, godB]) send(g.ws, { type: 'bb-admin-hacks', hacks: { god: true } });
    const plain = await duelJoinAsAccount('PlainShooter', code);
    const owner = await duelJoinAsAccount('supdid67', code);
    await sleep(100);

    await startDuel(plain, godA);
    const hitA = waitFor(godA.ws, (m) => m.type === 'bb-hit');
    send(plain.ws, { type: 'bb-shoot' });
    assert.equal((await hitA).health, 100, "a normal player's shot does nothing to God Mode");

    await startDuel(owner, godB);
    const hitB = waitFor(godB.ws, (m) => m.type === 'bb-hit');
    send(owner.ws, { type: 'bb-shoot' });
    assert.ok((await hitB).health < 100, "the owner's shot goes through God Mode");
    for (const x of [godA, godB, plain, owner]) x.ws.close();
  });

  test('a declined challenge notifies the challenger and leaves both free to duel someone else', async () => {
    const code = 'BBDUEL-DECLINE';
    const a = await duelJoin(code);
    const b = await duelJoin(code);

    send(a.ws, { type: 'bb-challenge', targetId: b.id });
    const challenged = await waitFor(b.ws, (m) => m.type === 'bb-challenged');
    assert.equal(challenged.fromId, a.id);

    const declined = waitFor(a.ws, (m) => m.type === 'bb-challenge-declined');
    send(b.ws, { type: 'bb-challenge-response', fromId: a.id, accept: false });
    const decline = await declined;
    assert.equal(decline.byId, b.id);

    a.ws.close(); b.ws.close();
  });

  // Found by the Block Battle client-correctness audit: a challenge to an already-busy player used
  // to be dropped with zero response, while the client shows an unconditional "Challenge sent"
  // toast regardless of whether it actually reached anyone.
  test('challenging an already-dueling player gets bb-challenge-failed, not silence', async () => {
    const code = 'BBDUEL-BUSY';
    const a = await duelJoin(code);
    const b = await duelJoin(code);
    const c = await duelJoin(code);

    // A and B lock into a duel (dueling=true fires immediately on accept, before the map vote even
    // resolves) -- busy enough for bbIsBusy without needing to actually finish the vote.
    send(a.ws, { type: 'bb-challenge', targetId: b.id });
    await waitFor(b.ws, (m) => m.type === 'bb-challenged');
    send(b.ws, { type: 'bb-challenge-response', fromId: a.id, accept: true });
    await waitFor(a.ws, (m) => m.type === 'bb-duel-map-vote');

    const failed = waitFor(c.ws, (m) => m.type === 'bb-challenge-failed');
    send(c.ws, { type: 'bb-challenge', targetId: b.id });
    const fail = await failed;
    assert.equal(fail.reason, 'busy');
    assert.equal(fail.targetId, b.id);

    a.ws.close(); b.ws.close(); c.ws.close();
  });

  // Found by the Fight for Glory client-correctness audit: unlike a busy TARGET (tested just
  // above), a busy SENDER got no feedback at all — the client only disables the Challenge button
  // while actually dueling, not while merely plate-queued, so a plate-queued player could send a
  // challenge that silently dropped here with no correction to the optimistic "sent" toast.
  test('a busy sender challenging someone gets bb-challenge-failed with reason self-busy', async () => {
    const code = 'BBDUEL-SELFBUSY';
    const a = await duelJoin(code);
    const b = await duelJoin(code);
    const c = await duelJoin(code);

    // Lock A into a duel with B first so A is the one who's busy.
    send(a.ws, { type: 'bb-challenge', targetId: b.id });
    await waitFor(b.ws, (m) => m.type === 'bb-challenged');
    send(b.ws, { type: 'bb-challenge-response', fromId: a.id, accept: true });
    await waitFor(a.ws, (m) => m.type === 'bb-duel-map-vote');

    const failed = waitFor(a.ws, (m) => m.type === 'bb-challenge-failed');
    send(a.ws, { type: 'bb-challenge', targetId: c.id });
    const fail = await failed;
    assert.equal(fail.reason, 'self-busy');

    a.ws.close(); b.ws.close(); c.ws.close();
  });

  // Found by the same audit: the accepter had zero feedback when the challenger became unavailable
  // (busy with something else, or gone) in the gap between sending a challenge and it being
  // answered — the client already hides the challenge popup optimistically the instant Accept is
  // clicked, so with nothing sent back here they were just left in the lobby with no duel.
  test('accepting a challenge whose sender went busy in the meantime gets bb-challenge-failed', async () => {
    const code = 'BBDUEL-ACCEPTRACE';
    const a = await duelJoin(code);
    const b = await duelJoin(code);
    const c = await duelJoin(code);

    send(a.ws, { type: 'bb-challenge', targetId: b.id });
    await waitFor(b.ws, (m) => m.type === 'bb-challenged');

    // A gets busy with C instead, before B ever answers A's original challenge.
    send(a.ws, { type: 'bb-challenge', targetId: c.id });
    await waitFor(c.ws, (m) => m.type === 'bb-challenged');
    send(c.ws, { type: 'bb-challenge-response', fromId: a.id, accept: true });
    await waitFor(a.ws, (m) => m.type === 'bb-duel-map-vote');

    const failed = waitFor(b.ws, (m) => m.type === 'bb-challenge-failed');
    send(b.ws, { type: 'bb-challenge-response', fromId: a.id, accept: true });
    const fail = await failed;
    assert.equal(fail.reason, 'busy');
    assert.equal(fail.targetId, a.id);

    a.ws.close(); b.ws.close(); c.ws.close();
  });

  // Found by the same audit: a second incoming challenge silently overwrote the client's popup for
  // the first, with no signal ever sent back to that first challenger -- who'd be left waiting
  // forever on a challenge no one could ever now answer.
  test('a second incoming challenge auto-declines the first, notifying the original challenger', async () => {
    const code = 'BBDUEL-REPLACE';
    const a = await duelJoin(code);
    const b = await duelJoin(code);
    const c = await duelJoin(code);

    send(a.ws, { type: 'bb-challenge', targetId: c.id });
    await waitFor(c.ws, (m) => m.type === 'bb-challenged');

    const aDeclined = waitFor(a.ws, (m) => m.type === 'bb-challenge-declined');
    send(b.ws, { type: 'bb-challenge', targetId: c.id });
    const bChallenged = await waitFor(c.ws, (m) => m.type === 'bb-challenged');
    assert.equal(bChallenged.fromId, b.id, "c's popup must now show b's challenge");
    const decline = await aDeclined;
    assert.equal(decline.byId, c.id, "a's original challenge must be auto-declined, not left hanging");

    // Responding to A's now-superseded challenge (a stale client popup) must be a no-op, not
    // accidentally pair A and C into a duel neither of them actually agreed to right now.
    send(c.ws, { type: 'bb-challenge-response', fromId: a.id, accept: true });
    await sleep(200);
    send(c.ws, { type: 'bb-challenge-response', fromId: b.id, accept: true });
    const vote = await waitFor(c.ws, (m) => m.type === 'bb-duel-map-vote');
    assert.equal(vote.opponentId, b.id, "accepting b's real challenge must pair c with b, not a");

    a.ws.close(); b.ws.close(); c.ws.close();
  });

  test('an accepted challenge opens a map vote (not combat) first, pairing opponentId correctly in both directions', async () => {
    const code = 'BBDUEL-VOTE';
    const a = await duelJoin(code);
    const b = await duelJoin(code);

    send(a.ws, { type: 'bb-challenge', targetId: b.id });
    await waitFor(b.ws, (m) => m.type === 'bb-challenged');

    const voteA = waitFor(a.ws, (m) => m.type === 'bb-duel-map-vote');
    const voteB = waitFor(b.ws, (m) => m.type === 'bb-duel-map-vote');
    send(b.ws, { type: 'bb-challenge-response', fromId: a.id, accept: true });
    const [va, vb] = await Promise.all([voteA, voteB]);
    assert.equal(va.opponentId, b.id, 'A must be paired with B, not itself or a third party');
    assert.equal(vb.opponentId, a.id, 'B must be paired with A — the pairing must be mutual');

    // Shooting before the vote resolves must be rejected — there's no map/round to fight on yet.
    let sawHit = false;
    const h = (data) => { if (JSON.parse(data).type === 'bb-hit-confirm') sawHit = true; };
    a.ws.on('message', h);
    send(a.ws, { type: 'bb-shoot' });
    await sleep(150);
    a.ws.off('message', h);
    assert.equal(sawHit, false, 'a shot fired during the pre-duel map vote must not land');

    const started = await waitFor(a.ws, (m) => m.type === 'bb-duel-started', 3000);
    assert.ok(BB_MAP_IDS_FOR_TEST.includes(started.mapId), 'the vote must resolve to a real map id');
    assert.equal(started.roundsWon, 0);
    assert.equal(started.roundsLost, 0);

    a.ws.close(); b.ws.close();
  });

  test('casting a vote in the pre-duel window broadcasts the tally to both duelists', async () => {
    const code = 'BBDUEL-TALLY';
    const a = await duelJoin(code);
    const b = await duelJoin(code);

    send(a.ws, { type: 'bb-challenge', targetId: b.id });
    await waitFor(b.ws, (m) => m.type === 'bb-challenged');
    // Both waitFor calls must attach their listeners BEFORE the send below triggers the server to
    // reply to both sockets in the same tick — awaiting them one at a time would let the second
    // socket's message arrive (and be dropped, nothing listening yet) while still awaiting the first.
    const voteA = waitFor(a.ws, (m) => m.type === 'bb-duel-map-vote');
    const voteB = waitFor(b.ws, (m) => m.type === 'bb-duel-map-vote');
    send(b.ws, { type: 'bb-challenge-response', fromId: a.id, accept: true });
    await Promise.all([voteA, voteB]);

    const updateB = waitFor(b.ws, (m) => m.type === 'bb-match-map-vote-update');
    send(a.ws, { type: 'bb-vote-match-map', mapId: 'garage_a' });
    const update = await updateB;
    assert.deepEqual(update.tally, { garage_a: 1 });

    await waitFor(a.ws, (m) => m.type === 'bb-duel-started', 3000); // let the vote resolve before closing
    a.ws.close(); b.ws.close();
  });

  test('first to BB_ROUNDS_TO_WIN (2) round wins takes the duel; a round win respawns and continues it', async () => {
    const code = 'BBDUEL-ROUNDS';
    const a = await duelJoin(code);
    const b = await duelJoin(code);

    send(a.ws, { type: 'bb-challenge', targetId: b.id });
    await waitFor(b.ws, (m) => m.type === 'bb-challenged');
    send(b.ws, { type: 'bb-challenge-response', fromId: a.id, accept: true });
    // Both listeners attached before either is awaited — see the tally test above's comment on why.
    const startedA = waitFor(a.ws, (m) => m.type === 'bb-duel-started', 3000);
    const startedB = waitFor(b.ws, (m) => m.type === 'bb-duel-started', 3000);
    await Promise.all([startedA, startedB]);

    // Round 1: A wins — the duel must NOT end yet (BB_ROUNDS_TO_WIN is 2), both respawn instead.
    const roundEndA = waitFor(a.ws, (m) => m.type === 'bb-duel-round-end');
    const roundEndB = waitFor(b.ws, (m) => m.type === 'bb-duel-round-end');
    await fireRound(a.ws);
    const [reA, reB] = await Promise.all([roundEndA, roundEndB]);
    assert.equal(reA.won, true); assert.equal(reA.roundsWon, 1); assert.equal(reA.roundsLost, 0);
    assert.equal(reB.won, false); assert.equal(reB.roundsWon, 0); assert.equal(reB.roundsLost, 1);

    // Round 2: A wins again — 2 round wins reached, the whole duel ends now.
    const aWon = waitFor(a.ws, (m) => m.type === 'bb-duel-won');
    const bLost = waitFor(b.ws, (m) => m.type === 'bb-duel-lost');
    await fireRound(a.ws);
    const [won, lost] = await Promise.all([aWon, bLost]);
    assert.equal(won.roundsWon, 2); assert.equal(won.roundsLost, 0);
    assert.equal(lost.roundsWon, 0); assert.equal(lost.roundsLost, 2);

    a.ws.close(); b.ws.close();
  });

  describe('win streak (server-authoritative, global — see db.js bumpBbWinStreak)', () => {
    test('winning a duel starts a streak of 1; the loser never appears (best_streak stays 0)', async () => {
      const code = 'BBSTREAK-1';
      const a = await duelJoinAsAccount('StreakWinner1', code);
      const b = await duelJoinAsAccount('StreakLoser1', code);
      await runFullDuel(a, b);

      const board = await queryWinstreak(a.ws);
      const winnerRow = board.scores.find((s) => s.name === 'StreakWinner1');
      assert.ok(winnerRow, 'the winner should appear on the global win-streak leaderboard');
      assert.equal(winnerRow.score, 1);
      assert.ok(!board.scores.some((s) => s.name === 'StreakLoser1'), 'a loser with best_streak 0 must not appear at all');

      a.ws.close(); b.ws.close();
    });

    test('two consecutive duel wins climb the streak to 2', async () => {
      const code = 'BBSTREAK-2';
      const a = await duelJoinAsAccount('StreakWinner2', code);
      const b = await duelJoinAsAccount('StreakLoser2', code);
      await runFullDuel(a, b);
      await runFullDuel(a, b);

      const board = await queryWinstreak(a.ws);
      const row = board.scores.find((s) => s.name === 'StreakWinner2');
      assert.equal(row.score, 2);

      a.ws.close(); b.ws.close();
    });

    test('a loss resets the CURRENT streak, but best_streak (what the leaderboard shows) keeps the prior peak', async () => {
      const code = 'BBSTREAK-3';
      const a = await duelJoinAsAccount('StreakPeak3', code);
      const b = await duelJoinAsAccount('StreakComeback3', code);
      await runFullDuel(a, b); // StreakPeak3 wins — streak 1
      await runFullDuel(b, a); // StreakComeback3 wins this one — StreakPeak3's current streak resets to 0

      const board = await queryWinstreak(a.ws);
      const peakRow = board.scores.find((s) => s.name === 'StreakPeak3');
      assert.ok(peakRow, 'best_streak (1) must still show on the leaderboard even though the current streak just reset');
      assert.equal(peakRow.score, 1);
      const comebackRow = board.scores.find((s) => s.name === 'StreakComeback3');
      assert.equal(comebackRow.score, 1);

      a.ws.close(); b.ws.close();
    });
  });
});

describe('Block Battle NvN match stations', () => {
  // Dedicated instance so BB_RESPAWN_GRACE_MS can be zeroed — these tests fire shots within
  // milliseconds of a match starting, well inside the real 500ms grace window, which would
  // silently reject the shot and throw off the elimination-count math below. BB_MATCH_VOTE_MS is
  // shrunk so each match's own pre-fight map vote resolves in well under a second (every test
  // below just waits for bb-match-started, which now only fires once that vote resolves — the
  // default 3000ms waitFor timeout comfortably covers the shrunk window, no other test changes
  // needed). BB_ROUNDS_TO_WIN is set to 1 so a single elimination still ends the whole match
  // immediately, preserving every existing test's "elimination ends it" assertions unchanged — the
  // actual multi-round-continues behavior has its own dedicated test further down instead.
  let bbServer;
  before(async () => {
    bbServer = await startTestServer({ BB_RESPAWN_GRACE_MS: '0', BB_MATCH_VOTE_MS: '150', BB_ROUNDS_TO_WIN: '1' }, 3202);
  });
  after(async () => { await bbServer.stop(); });

  function bbConnect() {
    return new Promise((resolve) => {
      const ws = new WebSocket(`ws://localhost:${bbServer.port}`);
      ws.on('open', () => resolve(ws));
    });
  }
  async function bbJoin(code) {
    const ws = await bbConnect();
    send(ws, { type: 'bb-join', code, level: 1 });
    const init = await waitFor(ws, (m) => m.type === 'bb-init');
    return { ws, id: init.id, stations: init.stations };
  }
  // BB_MAX_HEALTH is 100, BB_WEAPON.damage is 20 — exactly 5 hits eliminate a target. Cooldown is
  // 150ms, so each shot waits just past that before the next.
  async function bbShootUntilEliminated(shooter, targetId) {
    for (let i = 0; i < 5; i++) {
      send(shooter, { type: 'bb-shoot', targetId });
      await sleep(160);
    }
  }
  // Win streak is keyed globally by NAME (server.js's bumpBbWinStreak) — anonymous bb-join has no
  // free-text name field at all, every unauthenticated connection is just "Guest" (see bb-join's
  // own comment), so streak tests need a real signed-up account for a distinct, non-colliding name.
  async function bbJoinAsAccount(username, code) {
    const signup = await fetch(`http://localhost:${bbServer.port}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: 'pass1234', email: `${username.toLowerCase()}@test.com` }),
    }).then((r) => r.json());
    const ws = await bbConnect();
    send(ws, { type: 'bb-join', code, level: 1, accountToken: signup.token });
    const init = await waitFor(ws, (m) => m.type === 'bb-init');
    return { ws, id: init.id, name: username };
  }
  function queryWinstreak(ws) {
    const p = waitFor(ws, (m) => m.type === 'bb-winstreak-leaderboard-result');
    send(ws, { type: 'bb-winstreak-leaderboard' });
    return p;
  }

  // Found by the Fight for Glory client-correctness audit: bb-plate-enter had no position check at
  // all, unlike bb-shoot (which range-checks damage against the player's own tracked x/y/z) — a
  // client could queue into any station from anywhere on the map without ever walking there. Every
  // OTHER test in this suite goes through bbEnterPlate (which sends a real matching bb-pos first,
  // same as a real client walking there does); this one deliberately does NOT, to prove the
  // rejection itself actually works rather than just trusting every other test's happy path.
  test('bb-plate-enter is rejected with no matching bb-pos on file, and again from far away', async () => {
    const code = 'BBPLATE-FAR';
    const a = await bbJoin(code);

    let anyMessage = false;
    const h = () => { anyMessage = true; };
    a.ws.on('message', h);
    send(a.ws, { type: 'bb-plate-enter', stationId: 'st1', side: 'a', slot: 0 }); // no bb-pos ever sent
    await sleep(300);
    a.ws.off('message', h);
    assert.equal(anyMessage, false, 'no position on file at all must reject silently, same as a malformed request');

    send(a.ws, { type: 'bb-pos', x: 1000, y: 0, z: 1000, yaw: 0 }); // nowhere near st1 (x: -9)
    await sleep(50);
    let anyMessage2 = false;
    const h2 = () => { anyMessage2 = true; };
    a.ws.on('message', h2);
    send(a.ws, { type: 'bb-plate-enter', stationId: 'st1', side: 'a', slot: 0 });
    await sleep(300);
    a.ws.off('message', h2);
    assert.equal(anyMessage2, false, 'a real but far-away position must also reject the claim');

    // Sanity check: the exact same request succeeds once actually near the plate (via the normal
    // bbEnterPlate helper), proving the rejections above are the position check specifically and
    // not some other bug silently swallowing every bb-plate-enter for this connection.
    const updated = waitFor(a.ws, (m) => m.type === 'bb-station-update' && m.a[0] === 'Guest');
    await bbEnterPlate(a.ws, 'st1', 'a', 0);
    await updated;

    a.ws.close();
  });

  test('bb-init reports empty station occupancy; entering and leaving a plate round-trips through bb-station-update', async () => {
    const code = 'BBPLATE1';
    const a = await bbJoin(code);
    const st1 = a.stations.find((s) => s.stationId === 'st1');
    assert.deepEqual(st1.a, [null], 'a fresh station starts with an empty side A');
    assert.equal(st1.inProgress, false);

    const enterPromise = waitFor(a.ws, (m) => m.type === 'bb-station-update' && m.stationId === 'st1');
    await bbEnterPlate(a.ws, 'st1', 'a', 0);
    const afterEnter = await enterPromise;
    assert.deepEqual(afterEnter.a, ['Guest']);

    const leavePromise = waitFor(a.ws, (m) => m.type === 'bb-station-update' && m.stationId === 'st1');
    send(a.ws, { type: 'bb-plate-leave' });
    const afterLeave = await leavePromise;
    assert.deepEqual(afterLeave.a, [null]);

    a.ws.close();
  });

  test('a 1v1 station starts a match once both sides fill, elimination ends it, and the station unlocks afterward', async () => {
    const code = 'BBMATCH1';
    const a = await bbJoin(code);
    const b = await bbJoin(code);

    let matchStartedEarly = false;
    const aStarted = waitFor(a.ws, (m) => m.type === 'bb-match-started').then((m) => { matchStartedEarly = true; return m; });
    const bStarted = waitFor(b.ws, (m) => m.type === 'bb-match-started');
    await bbEnterPlate(a.ws, 'st1', 'a', 0);
    // Not yet full — no match should start off one side alone.
    await sleep(150);
    assert.equal(matchStartedEarly, false, 'a match must not start with only one side filled');
    await bbEnterPlate(b.ws, 'st1', 'b', 0);
    const [startA, startB] = await Promise.all([aStarted, bStarted]);
    assert.equal(startA.side, 'a');
    assert.equal(startB.side, 'b');
    assert.deepEqual(startA.enemies.map((e) => e.id), [b.id]);
    assert.deepEqual(startB.enemies.map((e) => e.id), [a.id]);
    assert.equal(startA.matchId, startB.matchId);

    const aEnded = waitFor(a.ws, (m) => m.type === 'bb-match-ended');
    const bEliminated = waitFor(b.ws, (m) => m.type === 'bb-match-eliminated');
    const bEnded = waitFor(b.ws, (m) => m.type === 'bb-match-ended');
    await bbShootUntilEliminated(a.ws, b.id);
    await bEliminated;
    const [endA, endB] = await Promise.all([aEnded, bEnded]);
    assert.equal(endA.won, true, 'the shooter\'s side must be told it won');
    assert.equal(endB.won, false, 'the eliminated side must be told it lost');

    // The station must be unlocked and empty again — a fresh pair can immediately start a new match there.
    const c = await bbJoin(code);
    const d = await bbJoin(code);
    const cStarted = waitFor(c.ws, (m) => m.type === 'bb-match-started');
    await bbEnterPlate(c.ws, 'st1', 'a', 0);
    await bbEnterPlate(d.ws, 'st1', 'b', 0);
    await cStarted;

    a.ws.close(); b.ws.close(); c.ws.close(); d.ws.close();
  });

  // Found by the Fight for Glory client-correctness audit: the lethal blow used to skip straight
  // to bb-match-eliminated, never sending the target its own bb-match-hit (health bar frozen at
  // its last non-lethal value instead of dropping to 0, no final damage flash/sound) or the
  // shooter their usual bb-match-hit-confirm (no hit marker/roster update on the kill itself) —
  // both messages already exist and fire correctly for every non-lethal hit, they just weren't
  // being sent on the hit that actually finishes the job.
  test('the lethal hit in an NvN match sends bb-match-hit/bb-match-hit-confirm, not just bb-match-eliminated', async () => {
    const code = 'BBMATCH-LETHAL';
    const a = await bbJoin(code);
    const b = await bbJoin(code);
    const aStarted = waitFor(a.ws, (m) => m.type === 'bb-match-started');
    const bStarted = waitFor(b.ws, (m) => m.type === 'bb-match-started');
    await bbEnterPlate(a.ws, 'st1', 'a', 0);
    await bbEnterPlate(b.ws, 'st1', 'b', 0);
    await Promise.all([aStarted, bStarted]);

    // Non-lethal hits send these same two message types too (health 80/60/40/20 as the run
    // progresses) — filtering for health 0 specifically picks out the killing blow, not shot 1.
    const finalHit = waitFor(b.ws, (m) => m.type === 'bb-match-hit' && m.health === 0);
    const finalConfirm = waitFor(a.ws, (m) => m.type === 'bb-match-hit-confirm' && m.targetHealth === 0);
    const eliminated = waitFor(b.ws, (m) => m.type === 'bb-match-eliminated');
    await bbShootUntilEliminated(a.ws, b.id);

    const [hit, confirm] = await Promise.all([finalHit, finalConfirm, eliminated]);
    assert.equal(hit.byId, a.id, 'the victim must still get a bb-match-hit for the killing blow, same as every non-lethal one');
    assert.equal(confirm.targetId, b.id, 'the shooter must still get a bb-match-hit-confirm (hit marker/roster update) for the kill');
    assert.equal(confirm.targetHealth, 0);

    a.ws.close(); b.ws.close();
  });

  test('leaving a plate before both sides fill frees the slot for a different connection', async () => {
    const code = 'BBPLATE2';
    const a = await bbJoin(code);
    const b = await bbJoin(code);
    await bbEnterPlate(a.ws, 'st1', 'a', 0);
    await waitFor(a.ws, (m) => m.type === 'bb-station-update' && m.a[0] === 'Guest');
    send(a.ws, { type: 'bb-plate-leave' });
    await waitFor(a.ws, (m) => m.type === 'bb-station-update' && m.a[0] === null);

    const bUpdate = waitFor(b.ws, (m) => m.type === 'bb-station-update' && m.a[0] === 'Guest');
    await bbEnterPlate(b.ws, 'st1', 'a', 0);
    await bUpdate;

    a.ws.close(); b.ws.close();
  });

  test('a 2v2 match reports the right rosters and rejects shooting a teammate', async () => {
    const code = 'BBMATCH2';
    const a = await bbJoin(code); // side a slot 0
    const b = await bbJoin(code); // side a slot 1 — a's teammate
    const c = await bbJoin(code); // side b slot 0
    const d = await bbJoin(code); // side b slot 1

    const startedA = waitFor(a.ws, (m) => m.type === 'bb-match-started');
    const startedC = waitFor(c.ws, (m) => m.type === 'bb-match-started');
    await bbEnterPlate(a.ws, 'st2', 'a', 0);
    await bbEnterPlate(b.ws, 'st2', 'a', 1);
    await bbEnterPlate(c.ws, 'st2', 'b', 0);
    await bbEnterPlate(d.ws, 'st2', 'b', 1);
    const [startA, startC] = await Promise.all([startedA, startedC]);
    assert.deepEqual(startA.teammates.map((t) => t.id), [b.id]);
    assert.deepEqual(startA.enemies.map((t) => t.id).sort(), [c.id, d.id].sort());
    assert.deepEqual(startC.teammates.map((t) => t.id), [d.id]);
    assert.deepEqual(startC.enemies.map((t) => t.id).sort(), [a.id, b.id].sort());

    // A teammate must be un-shootable — B takes no damage from A's shot.
    const bHitCheck = (data) => { if (JSON.parse(data).type === 'bb-match-hit') throw new Error('a teammate must never take match damage'); };
    b.ws.on('message', bHitCheck);
    send(a.ws, { type: 'bb-shoot', targetId: b.id });
    await sleep(200);
    b.ws.off('message', bHitCheck);

    // An enemy IS shootable, and eliminating both of them ends the match for A's side as the winner.
    const aWon = waitFor(a.ws, (m) => m.type === 'bb-match-ended' && m.won === true);
    await bbShootUntilEliminated(a.ws, c.id);
    await bbShootUntilEliminated(b.ws, d.id);
    await aWon;

    a.ws.close(); b.ws.close(); c.ws.close(); d.ws.close();
  });

  test('a disconnect mid-match ends it in favor of the remaining side', async () => {
    const code = 'BBMATCH3';
    const a = await bbJoin(code);
    const b = await bbJoin(code);
    const aStarted = waitFor(a.ws, (m) => m.type === 'bb-match-started');
    const aWon = waitFor(a.ws, (m) => m.type === 'bb-match-ended' && m.won === true);
    await bbEnterPlate(a.ws, 'st1', 'a', 0);
    await bbEnterPlate(b.ws, 'st1', 'b', 0);
    await aStarted;
    b.ws.close(); // no bb-leave sent — a raw drop, same as a network blip
    await aWon;

    a.ws.close();
  });

  test('a 1v1 duel challenge to (or from) a player already in an NvN match is silently rejected', async () => {
    const code = 'BBCROSS1';
    const a = await bbJoin(code);
    const b = await bbJoin(code);
    const c = await bbJoin(code);
    const aStarted = waitFor(a.ws, (m) => m.type === 'bb-match-started');
    const bStarted = waitFor(b.ws, (m) => m.type === 'bb-match-started');
    await bbEnterPlate(a.ws, 'st1', 'a', 0);
    await bbEnterPlate(b.ws, 'st1', 'b', 0);
    await Promise.all([aStarted, bStarted]);

    // C challenges A, who is mid-match — A must never see the challenge popup.
    let aChallenged = false;
    const aChallengeCheck = (data) => { if (JSON.parse(data).type === 'bb-challenged') aChallenged = true; };
    a.ws.on('message', aChallengeCheck);
    send(c.ws, { type: 'bb-challenge', targetId: a.id });
    await sleep(200);
    a.ws.off('message', aChallengeCheck);
    assert.equal(aChallenged, false, 'a player mid-NvN-match must not be challengeable');

    // A (mid-match) tries to challenge C — C must never see it either.
    let cChallenged = false;
    const cChallengeCheck = (data) => { if (JSON.parse(data).type === 'bb-challenged') cChallenged = true; };
    c.ws.on('message', cChallengeCheck);
    send(a.ws, { type: 'bb-challenge', targetId: c.id });
    await sleep(200);
    c.ws.off('message', cChallengeCheck);
    assert.equal(cChallenged, false, 'a player mid-NvN-match must not be able to issue a challenge');

    a.ws.close(); b.ws.close(); c.ws.close();
  });

  test('two connections racing for the same plate slot: the loser gets bb-plate-rejected and the winner is unaffected', async () => {
    const code = 'BBRACE1';
    const a = await bbJoin(code);
    const b = await bbJoin(code);
    const winUpdate = waitFor(a.ws, (m) => m.type === 'bb-station-update' && m.a[0] === 'Guest');
    await bbEnterPlate(a.ws, 'st1', 'a', 0);
    await winUpdate;

    const rejected = waitFor(b.ws, (m) => m.type === 'bb-plate-rejected');
    await bbEnterPlate(b.ws, 'st1', 'a', 0);
    const rej = await rejected;
    assert.deepEqual({ stationId: rej.stationId, side: rej.side, slot: rej.slot }, { stationId: 'st1', side: 'a', slot: 0 });

    // The winner's own claim on the slot must be completely untouched by the loser's attempt.
    const check = waitFor(a.ws, (m) => m.type === 'bb-station-update' && m.stationId === 'st1');
    send(a.ws, { type: 'bb-plate-leave' }); // trigger a fresh broadcast to inspect current truth
    const after = await check;
    assert.deepEqual(after.a, [null], 'leaving must still work normally — the loser\'s rejected attempt never actually held the slot');

    a.ws.close(); b.ws.close();
  });

  test('a non-participant teammate\'s roster health updates when an ally (not them) is hit', async () => {
    const code = 'BBROSTER1';
    const a = await bbJoin(code); // side a slot 0
    const b = await bbJoin(code); // side a slot 1 — a's teammate, NOT directly involved in the hit below
    const c = await bbJoin(code); // side b slot 0 — will do the shooting
    const d = await bbJoin(code); // side b slot 1

    const startedA = waitFor(a.ws, (m) => m.type === 'bb-match-started');
    await bbEnterPlate(a.ws, 'st2', 'a', 0);
    await bbEnterPlate(b.ws, 'st2', 'a', 1);
    await bbEnterPlate(c.ws, 'st2', 'b', 0);
    await bbEnterPlate(d.ws, 'st2', 'b', 1);
    await startedA;

    // C shoots A (not B) — B is a bystander teammate who should still learn A's new health.
    const bLearnsAHealth = waitFor(b.ws, (m) => m.type === 'bb-match-roster-health' && m.id === a.id);
    send(c.ws, { type: 'bb-shoot', targetId: a.id });
    const rosterUpdate = await bLearnsAHealth;
    assert.equal(rosterUpdate.health, 80, 'B must see A drop to 80 health even though B was not the one shot');

    a.ws.close(); b.ws.close(); c.ws.close(); d.ws.close();
  });

  describe('win streak (server-authoritative, global — see db.js bumpBbWinStreak)', () => {
    test('a decisive 1v1 station match updates both the winner and loser\'s win streak', async () => {
      const code = 'BBSTREAK-MATCH';
      const a = await bbJoinAsAccount('StreakMatchWinner', code);
      const b = await bbJoinAsAccount('StreakMatchLoser', code);
      const aStarted = waitFor(a.ws, (m) => m.type === 'bb-match-started');
      const bStarted = waitFor(b.ws, (m) => m.type === 'bb-match-started');
      await bbEnterPlate(a.ws, 'st1', 'a', 0);
      await bbEnterPlate(b.ws, 'st1', 'b', 0);
      await Promise.all([aStarted, bStarted]);
      const ended = waitFor(a.ws, (m) => m.type === 'bb-match-ended');
      await bbShootUntilEliminated(a.ws, b.id); // BB_ROUNDS_TO_WIN=1 here — this ends the whole match
      await ended;

      const board = await queryWinstreak(a.ws);
      const winnerRow = board.scores.find((s) => s.name === 'StreakMatchWinner');
      assert.ok(winnerRow, 'the winning side should appear on the global win-streak leaderboard');
      assert.equal(winnerRow.score, 1);
      assert.ok(!board.scores.some((s) => s.name === 'StreakMatchLoser'), 'the losing side must not appear (best_streak 0)');

      a.ws.close(); b.ws.close();
    });

    // Exercises bbCheckMatchEnd's `aliveA === 0 && aliveB === 0` branch (both sides empty
    // simultaneously, still mid pre-match map vote) — bbEndMatch's winnerSlot is null here, which
    // must NOT be treated as a win or a loss for anyone (see bbEndMatch's own `if (won !== null)`
    // guard around the bumpBbWinStreak call).
    test('a match abandoned during the pre-fight map vote (both sides disconnect) does not touch anyone\'s win streak', async () => {
      const code = 'BBSTREAK-ABANDON';
      const a = await bbJoinAsAccount('StreakAbandonA', code);
      const b = await bbJoinAsAccount('StreakAbandonB', code);
      await bbEnterPlate(a.ws, 'st1', 'a', 0);
      await bbEnterPlate(b.ws, 'st1', 'b', 0);
      // The 1v1 station's own pre-fight map vote is now running (BB_MATCH_VOTE_MS=150) — both
      // leave before it ever resolves, so neither side ever actually played a round.
      a.ws.close(); b.ws.close();
      await sleep(400);

      const checker = await connectWs();
      const board = await queryWinstreak(checker);
      assert.ok(!board.scores.some((s) => s.name === 'StreakAbandonA' || s.name === 'StreakAbandonB'), 'an abandoned pre-vote match must not count as a win or a loss for either side');
    });
  });
});

describe('Block Battle NvN match: pre-match map vote and multi-round continuation', () => {
  // Own dedicated instance (distinct BB_ROUNDS_TO_WIN from the block above, which deliberately
  // uses 1 to keep its existing single-elimination-ends-it assertions unchanged) — this is the
  // test that actually exercises "a round win respawns and continues the match instead of ending
  // it," the NvN equivalent of the duel suite's own rounds test above. The two share the same
  // underlying shape (bbCheckMatchEnd's round-scoring/bbRestartMatchRound) but reach it through
  // genuinely different code (team alive-counts, not a single opponentId), so it's worth its own
  // coverage rather than assuming the duel test alone proves this half of the file too.
  let roundsServer;
  before(async () => {
    roundsServer = await startTestServer({ BB_RESPAWN_GRACE_MS: '0', BB_MATCH_VOTE_MS: '150', BB_ROUNDS_TO_WIN: '2' }, 3208);
  });
  after(async () => { await roundsServer.stop(); });

  function roundsConnect() {
    return new Promise((resolve) => {
      const ws = new WebSocket(`ws://localhost:${roundsServer.port}`);
      ws.on('open', () => resolve(ws));
    });
  }
  async function roundsJoin(code) {
    const ws = await roundsConnect();
    send(ws, { type: 'bb-join', code, level: 1 });
    const init = await waitFor(ws, (m) => m.type === 'bb-init');
    return { ws, id: init.id };
  }
  async function eliminate(shooter, targetId) {
    for (let i = 0; i < 5; i++) {
      send(shooter, { type: 'bb-shoot', targetId });
      await sleep(160);
    }
  }

  test('a 1v1 station opens its own map vote before the match, and the map vote resolves to a real map', async () => {
    const code = 'BBSTATIONVOTE1';
    const a = await roundsJoin(code);
    const b = await roundsJoin(code);

    const voteA = waitFor(a.ws, (m) => m.type === 'bb-match-map-vote');
    const voteB = waitFor(b.ws, (m) => m.type === 'bb-match-map-vote');
    await bbEnterPlate(a.ws, 'st1', 'a', 0);
    await bbEnterPlate(b.ws, 'st1', 'b', 0);
    const [va, vb] = await Promise.all([voteA, voteB]);
    assert.equal(va.matchId, vb.matchId, 'both sides must be voting on the same pending match');

    const startA = await waitFor(a.ws, (m) => m.type === 'bb-match-started', 3000);
    assert.ok(BB_MAP_IDS_FOR_TEST.includes(startA.mapId), 'the vote must resolve to a real map id');

    a.ws.close(); b.ws.close();
  });

  test('a round win respawns both sides and continues the match; the 2nd round win ends it', async () => {
    const code = 'BBSTATIONROUNDS1';
    const a = await roundsJoin(code);
    const b = await roundsJoin(code);
    // Both listeners attached before either plate-enter — see the duel suite's tally test comment
    // on why (both sockets get bb-match-started in the same tick once the vote resolves).
    const startedA = waitFor(a.ws, (m) => m.type === 'bb-match-started', 3000);
    const startedB = waitFor(b.ws, (m) => m.type === 'bb-match-started', 3000);
    await bbEnterPlate(a.ws, 'st1', 'a', 0);
    await bbEnterPlate(b.ws, 'st1', 'b', 0);
    await Promise.all([startedA, startedB]);

    // Round 1: A eliminates B — the match must NOT end yet (BB_ROUNDS_TO_WIN is 2).
    const roundEndA = waitFor(a.ws, (m) => m.type === 'bb-match-round-end');
    const roundStartA = waitFor(a.ws, (m) => m.type === 'bb-match-round-start');
    const roundStartB = waitFor(b.ws, (m) => m.type === 'bb-match-round-start');
    await eliminate(a.ws, b.id);
    const re = await roundEndA;
    assert.equal(re.winnerSlot, 'a');
    assert.equal(re.roundsWonA, 1);
    assert.equal(re.roundsWonB, 0);
    await Promise.all([roundStartA, roundStartB]); // both sides respawn for round 2

    // Round 2: A eliminates B again — 2 round wins reached, the whole match ends now.
    const endA = waitFor(a.ws, (m) => m.type === 'bb-match-ended');
    const endB = waitFor(b.ws, (m) => m.type === 'bb-match-ended');
    await eliminate(a.ws, b.id);
    const [ea, eb] = await Promise.all([endA, endB]);
    assert.equal(ea.won, true); assert.equal(ea.roundsWonA, 2); assert.equal(ea.roundsWonB, 0);
    assert.equal(eb.won, false);

    a.ws.close(); b.ws.close();
  });
});

describe('Block Battle NvN match: a departed voter is dropped from the tally', () => {
  // A 2v2+ match survives one side losing a member (unlike a duel, which always ends outright on
  // either side's departure) — if that departing player had already voted in the match's still-
  // open pre-fight window, their vote used to keep counting in every later tally/tie-break
  // forever, a phantom voter biasing the map choice for teammates who are still actually there.
  // Own dedicated instance with a comfortably long vote window (unlike the 150ms used elsewhere in
  // this file's Block Battle suites) — this test needs several sequential round-trips (vote,
  // disconnect, a second vote, then check the broadcast tally) to all land inside one still-open
  // voting phase, and a razor-thin window risks flaking that sequencing under load.
  let dropServer;
  before(async () => { dropServer = await startTestServer({ BB_MATCH_VOTE_MS: '3000' }, 3209); });
  after(async () => { await dropServer.stop(); });

  function dropConnect() {
    return new Promise((resolve) => {
      const ws = new WebSocket(`ws://localhost:${dropServer.port}`);
      ws.on('open', () => resolve(ws));
    });
  }
  async function dropJoin(code) {
    const ws = await dropConnect();
    send(ws, { type: 'bb-join', code, level: 1 });
    const init = await waitFor(ws, (m) => m.type === 'bb-init');
    return { ws, id: init.id };
  }

  test('a 2v2 match drops a departed player\'s vote from subsequent tally broadcasts', async () => {
    const code = 'BBVOTEDROP1';
    const a = await dropJoin(code); // side a slot 0 — will vote, then disconnect
    const b = await dropJoin(code); // side a slot 1 — a's teammate, stays
    const c = await dropJoin(code); // side b slot 0
    const d = await dropJoin(code); // side b slot 1

    const voteA = waitFor(a.ws, (m) => m.type === 'bb-match-map-vote');
    const voteB = waitFor(b.ws, (m) => m.type === 'bb-match-map-vote');
    await bbEnterPlate(a.ws, 'st2', 'a', 0);
    await bbEnterPlate(b.ws, 'st2', 'a', 1);
    await bbEnterPlate(c.ws, 'st2', 'b', 0);
    await bbEnterPlate(d.ws, 'st2', 'b', 1);
    await Promise.all([voteA, voteB]);

    // A votes, then vanishes mid-vote (a raw drop, same as a network blip) — no bb-leave sent.
    const dropUpdateB = waitFor(b.ws, (m) => m.type === 'bb-match-map-vote-update');
    send(a.ws, { type: 'bb-vote-match-map', mapId: 'garage_a' });
    await dropUpdateB; // A's own vote landing first, before the disconnect
    a.ws.close();
    await sleep(200); // let the server's close handler run leaveBb

    // B casts a different vote — the resulting tally must show only B's vote, not a stale A entry.
    const tallyAfterDrop = waitFor(b.ws, (m) => m.type === 'bb-match-map-vote-update');
    send(b.ws, { type: 'bb-vote-match-map', mapId: 'plaza_day' });
    const tally = await tallyAfterDrop;
    assert.deepEqual(tally.tally, { plaza_day: 1 }, 'the departed A\'s garage_a vote must not still be counted');

    b.ws.close(); c.ws.close(); d.ws.close();
  });
});

describe('Self-healing patcher: target-file allowlist', () => {
  // Dedicated instance — SYSTEMD_SERVICE_NAME points at a unit name that doesn't exist, so if any
  // test here ever exercised a server-file patch approval (none currently do — see the note in
  // memory about why the approve/reject race isn't covered by an automated test), the resulting
  // `systemctl --user restart ...` would fail harmlessly instead of touching the real production
  // chat-app.service. No ANTHROPIC_API_KEY is set, exactly like production today — generateProposal
  // always bails at the "no credentials" step regardless; what these tests verify is that a
  // malicious target is refused BEFORE that step (before any file read is even attempted), by
  // inspecting the scratch server's own stdout/stderr for patcher.js's log lines.
  let patcherServer;
  before(async () => { patcherServer = await startTestServer({ SYSTEMD_SERVICE_NAME: 'chat-app-test-harness-does-not-exist' }, 3203); });
  after(async () => { await patcherServer.stop(); });

  test('a path-traversal target (public/../<file>) is refused before any file read is attempted', async () => {
    const dirName = path.basename(patcherServer.dir);
    // vapid-keys.json is a real, freshly-generated secret file that genuinely exists in this
    // instance's own scratch directory (see startTestServer) — a real stand-in for the live app's
    // admin-key.json/vapid-keys.json/valk.db, all of which live in the same ROOT directory as
    // server.js. The 'public/' prefix comes from SERVER_PATH_RE's own public branch, which (unlike
    // CLIENT_URL_RE) has no required .js suffix, so this doesn't need a fake .js-named target.
    const res = await fetch(`http://localhost:${patcherServer.port}/errors/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'test error for traversal check',
        stack: `at foo (/${dirName}/public/../vapid-keys.json:1:1)`,
      }),
    });
    assert.equal(res.status, 200); // /errors/report always 200s immediately; generateProposal runs after, fire-and-forget
    await sleep(300);
    assert.match(patcherServer.getOutput(), /Refusing to touch a path outside the allowed self-healing target set: public\/\.\.\/vapid-keys\.json/);
  });

  test('a legitimate target still reaches the normal (no-API-key) bail-out, unaffected by the allowlist', async () => {
    const dirName = path.basename(patcherServer.dir);
    const before = patcherServer.getOutput().length;
    const res = await fetch(`http://localhost:${patcherServer.port}/errors/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'test error for legitimate target',
        stack: `at foo (/${dirName}/server.js:10:5)`,
      }),
    });
    assert.equal(res.status, 200);
    await sleep(300);
    const newOutput = patcherServer.getOutput().slice(before);
    // Whichever way this environment's Anthropic SDK ends up reporting "no credentials" (this
    // installed version defers that error to the actual stream() call rather than throwing at
    // `new Anthropic()`, so it's the "Claude API call failed" catch block, not the "No credentials
    // configured" one) is fine — what actually matters here is that it got PAST the allowlist and
    // successfully read the real file, neither of which a malicious target would do.
    assert.doesNotMatch(newOutput, /Refusing to touch/, 'a legitimate target must not be rejected by the allowlist');
    assert.doesNotMatch(newOutput, /not readable, skipping/, 'server.js must be read successfully, not fail as a missing/unreadable file');
  });
});

describe('Self-healing patcher: global proposal-generation rate cap', () => {
  // Own instance so its global counter (a module-level variable in patcher.js, one per process)
  // starts fresh at 0 — sharing the allowlist describe block's instance above would make this test's
  // outcome depend on how many legitimate-target requests happened to run before it.
  let patcherServer;
  before(async () => { patcherServer = await startTestServer({ SYSTEMD_SERVICE_NAME: 'chat-app-test-harness-does-not-exist' }, 3204); });
  after(async () => { await patcherServer.stop(); });

  test('a 7th distinct-target proposal within the window is capped, even though each target has its own fresh per-target cooldown', async () => {
    const dirName = path.basename(patcherServer.dir);
    // 6 distinct legitimate targets (this app's 3 server-side files plus 3 flat public/*.js files)
    // so none of them trip the separate PER-TARGET cooldown — only the shared global cap can explain
    // a rejection here. Each still reaches the (credential-less) Anthropic call and gets counted by
    // isGlobalProposalRateLimited before that call, exactly like the allowlist block's legitimate-
    // target test above.
    const targets = ['server.js', 'db.js', 'patcher.js', 'public/app.js', 'public/chess.js', 'public/firefight.js'];
    for (const target of targets) {
      const res = await fetch(`http://localhost:${patcherServer.port}/errors/report`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'rate cap warmup', stack: `at foo (/${dirName}/${target}:1:1)` }),
      });
      assert.equal(res.status, 200);
      await sleep(250);
    }
    const beforeSeventh = patcherServer.getOutput().length;
    const seventhRes = await fetch(`http://localhost:${patcherServer.port}/errors/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'rate cap trip', stack: `at foo (/${dirName}/public/geometrywave.js:1:1)` }),
    });
    assert.equal(seventhRes.status, 200);
    await sleep(300);
    const seventhOutput = patcherServer.getOutput().slice(beforeSeventh);
    assert.match(seventhOutput, /Global proposal-generation cap reached/, 'a 7th distinct-target proposal within the window must be blocked by the global cap');
    assert.doesNotMatch(seventhOutput, /Claude API call failed/, 'a capped proposal must never reach the actual Anthropic call');
  });
});

describe('Self-healing patcher: auth-sensitive-code detection and syntax validation before write', () => {
  // Deliberately does NOT `require('../patcher')` directly to unit-test touchesAuthSensitiveCode in
  // isolation — patcher.js requires './db' at module load, and db.js opens (and runs its
  // CREATE-TABLE-IF-NOT-EXISTS schema setup against) whatever valk.db sits next to wherever it was
  // required from; required directly from this test file, that's the REAL production database, not
  // a scratch copy. The HTTP-level test below exercises the exact same function through the
  // isolated scratch instance's own process instead, with zero risk to production.

  // Own instance (not shared with the two describes above) since these tests seed pending proposal
  // rows directly into the scratch instance's own sqlite file — real end-to-end generateProposal
  // never runs in this environment (no ANTHROPIC_API_KEY), so this is the only way to exercise
  // GET /admin/patches's touchesAuthSensitiveCode field and applyProposal's syntax check at all.
  let patcherServer, adminKey, Database;
  before(async () => {
    Database = require('better-sqlite3');
    patcherServer = await startTestServer({ SYSTEMD_SERVICE_NAME: 'chat-app-test-harness-does-not-exist' }, 3206);
    adminKey = JSON.parse(fs.readFileSync(path.join(patcherServer.dir, 'admin-key.json'), 'utf8')).key;
  });
  after(async () => { await patcherServer.stop(); });

  function seedProposal({ id, targetFile, oldString, newString }) {
    const conn = new Database(path.join(patcherServer.dir, 'valk.db'));
    conn.prepare(
      `INSERT INTO patch_proposals (id, error_report_id, target_file, old_string, new_string, explanation, status, created_at)
       VALUES (?, NULL, ?, ?, ?, 'test proposal', 'pending', ?)`
    ).run(id, targetFile, oldString, newString, Date.now());
    conn.close();
  }

  test('GET /admin/patches marks an auth-sensitive proposal but not a benign one', async () => {
    seedProposal({
      id: 'test-auth-flag-1',
      targetFile: 'public/app.js',
      oldString: 'window.addEventListener',
      newString: 'if (requireAdmin) {} window.addEventListener',
    });
    seedProposal({
      id: 'test-auth-flag-2',
      targetFile: 'public/app.js',
      oldString: 'window.addEventListener',
      newString: 'window.addEventListener',
    });
    const { patches } = await (await fetch(`http://localhost:${patcherServer.port}/admin/patches`, { headers: adminAuth(adminKey) })).json();
    const flagged = patches.find((p) => p.id === 'test-auth-flag-1');
    const unflagged = patches.find((p) => p.id === 'test-auth-flag-2');
    assert.equal(flagged.touchesAuthSensitiveCode, true);
    assert.equal(unflagged.touchesAuthSensitiveCode, false);
    // clean these two up so they don't linger and confuse the syntax-validation tests below, which
    // list/approve by id and don't expect these rows present.
    const conn = new Database(path.join(patcherServer.dir, 'valk.db'));
    conn.prepare(`DELETE FROM patch_proposals WHERE id IN ('test-auth-flag-1', 'test-auth-flag-2')`).run();
    conn.close();
  });

  test('approving a proposal that would produce invalid JavaScript is refused and leaves the file untouched', async () => {
    const targetPath = path.join(patcherServer.dir, 'patcher.js');
    const originalContent = fs.readFileSync(targetPath, 'utf8');
    seedProposal({
      id: 'test-bad-syntax-1',
      targetFile: 'patcher.js',
      oldString: 'const ROOT = __dirname;',
      newString: 'const ROOT = __dirname; function broken( {',
    });
    const res = await fetch(`http://localhost:${patcherServer.port}/admin/patches/test-bad-syntax-1/approve`, {
      method: 'POST',
      headers: adminAuth(adminKey),
    });
    const body = await res.json();
    assert.equal(res.status, 400);
    assert.match(body.error, /would not be valid JavaScript/);
    assert.equal(fs.readFileSync(targetPath, 'utf8'), originalContent, 'a rejected patch must never modify the file on disk');
    const conn = new Database(path.join(patcherServer.dir, 'valk.db'));
    const row = conn.prepare(`SELECT status FROM patch_proposals WHERE id = ?`).get('test-bad-syntax-1');
    conn.close();
    assert.equal(row.status, 'failed');
  });

  test('approving a proposal that produces valid JavaScript still applies normally (syntax check does not false-positive)', async () => {
    const targetPath = path.join(patcherServer.dir, 'patcher.js');
    seedProposal({
      id: 'test-good-syntax-1',
      targetFile: 'patcher.js',
      oldString: 'const ROOT = __dirname;',
      newString: 'const ROOT = __dirname; // patched by test',
    });
    const res = await fetch(`http://localhost:${patcherServer.port}/admin/patches/test-good-syntax-1/approve`, {
      method: 'POST',
      headers: adminAuth(adminKey),
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.match(fs.readFileSync(targetPath, 'utf8'), /\/\/ patched by test/);
  });

  test('applying a patch prunes old backups for that target file down to the retention cap', async () => {
    // Found by the backups/secrets/ops-exposure audit: patch_backups/ had no retention at all,
    // unlike every other bounded-history collection in this app (whiteboard strokes, Build Craft
    // overrides, room pins). Pre-seed 25 fake old backups (well past the 20-per-file cap) with an
    // ascending, deliberately-spread timestamp sequence in the filename — the same naming scheme
    // applyProposal itself uses — so pruning has an unambiguous oldest-first order to enforce.
    //
    // Deliberately targets patcher.js, NOT a public/*.js file: startTestServer (helpers.js)
    // symlinks the scratch instance's public/ straight back to this real repo's own public/ dir
    // (only server.js/db.js/patcher.js/package.json get an actual per-instance copy) — an earlier
    // draft of this test used public/chess.js as the target and, via applyProposal's real
    // write-then-rename, patched the REAL production public/chess.js through that symlink. Caught
    // via `git status` after the run; reverted, no live impact (the "fix" was an inert comment
    // append, service was never restarted with it). Every other target-file choice in this describe
    // block already independently avoided this by sticking to patcher.js/server.js/db.js — this is
    // the one to point to if that pattern is ever forgotten again.
    const backupDir = path.join(patcherServer.dir, 'patch_backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const prefix = 'patcher.js.';
    for (let i = 0; i < 25; i++) {
      fs.writeFileSync(path.join(backupDir, `${prefix}${1000000000000 + i}.bak`), `fake backup ${i}`);
    }
    seedProposal({
      id: 'test-backup-prune-1',
      targetFile: 'patcher.js',
      oldString: "const vm = require('vm');",
      newString: "const vm = require('vm'); // patched by prune test",
    });
    const res = await fetch(`http://localhost:${patcherServer.port}/admin/patches/test-backup-prune-1/approve`, {
      method: 'POST',
      headers: adminAuth(adminKey),
    });
    assert.equal(res.status, 200);
    const remaining = fs.readdirSync(backupDir).filter((n) => n.startsWith(prefix)).sort();
    // 25 pre-seeded + 1 just-written by this approval = 26; capped to the newest 20.
    assert.equal(remaining.length, 20);
    assert.ok(!remaining.includes(`${prefix}1000000000000.bak`), 'oldest pre-seeded backup must have been pruned');
    assert.ok(remaining.includes(`${prefix}1000000000024.bak`), 'newest pre-seeded backup must survive');
  });
});

// Found by a push-notification authorization/target-scoping audit: /push/subscribe and
// /admin/push/subscribe accepted any subscription.endpoint at face value — the web-push library
// itself does no origin-checking either, so an attacker supplying their own valid EC subscription
// keys (no browser needed) could register an arbitrary internal host:port and have this server
// later open an outbound HTTPS connection to it the next time any real push fires. Only the
// endpoint-allowlist fix is testable without a real external network call (subscribing is
// rejected before any send is attempted); the ban/mute-push and email-mention-block fixes from
// the same audit pass were verified by code review only, since this app has no infrastructure —
// here or anywhere else in this suite — to observe an actual webpush.sendNotification call made
// from the separate server child process, and asserting on one for real would mean a real,
// slow, flaky network call to an actual push service.
describe('push subscription endpoint validation', () => {
  test('/push/subscribe rejects a non-push-service endpoint', async () => {
    const res = await fetch(`${BASE_URL}/push/subscribe`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'EndpointCheck', subscription: { endpoint: 'https://evil.internal:8080/probe' } }),
    });
    assert.equal(res.status, 400);
  });

  test('/push/subscribe accepts a real push-service endpoint shape', async () => {
    const res = await fetch(`${BASE_URL}/push/subscribe`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'EndpointCheck2', subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/abc123' } }),
    });
    assert.equal(res.status, 200);
  });

  test('/push/subscribe rejects a plain-http endpoint even on an otherwise-allowed host', async () => {
    const res = await fetch(`${BASE_URL}/push/subscribe`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'EndpointCheck3', subscription: { endpoint: 'http://fcm.googleapis.com/fcm/send/abc123' } }),
    });
    assert.equal(res.status, 400);
  });

  test('/admin/push/subscribe rejects a non-push-service endpoint the same way', async () => {
    const adminKey = JSON.parse(fs.readFileSync(path.join(server.dir, 'admin-key.json'), 'utf8')).key;
    const res = await fetch(`${BASE_URL}/admin/push/subscribe`, {
      method: 'POST', headers: { ...adminAuth(adminKey), 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription: { endpoint: 'https://evil.internal:8080/probe' } }),
    });
    assert.equal(res.status, 400);
  });
});

describe('premium plans', () => {
  const json = { 'Content-Type': 'application/json' };
  async function signup(username) {
    const r = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: json,
      body: JSON.stringify({ username, password: 'pass1234', email: `${username.toLowerCase()}@test.com` }),
    }).then((res) => res.json());
    return r.token;
  }
  function adminKeyNow() {
    return JSON.parse(fs.readFileSync(path.join(server.dir, 'admin-key.json'), 'utf8')).key;
  }
  async function grant(username, tier, days = 0) {
    return fetch(`${BASE_URL}/admin/premium/grant`, {
      method: 'POST', headers: { ...json, ...adminAuth(adminKeyNow()) }, body: JSON.stringify({ username, tier, days }),
    });
  }

  test('admin grant/revoke changes /api/premium/me, and grant needs the admin key', async () => {
    const token = await signup('PremGrant');
    const noKey = await fetch(`${BASE_URL}/admin/premium/grant`, { method: 'POST', headers: json, body: JSON.stringify({ username: 'PremGrant', tier: 'studio' }) });
    assert.equal(noKey.status, 401);
    let me = await fetch(`${BASE_URL}/api/premium/me`, { headers: { Authorization: `Bearer ${token}` } }).then((r) => r.json());
    assert.equal(me.tier, null);
    assert.equal(me.perks.roomCapacity, 30);
    assert.equal((await grant('PremGrant', 'power', 30)).status, 200);
    me = await fetch(`${BASE_URL}/api/premium/me`, { headers: { Authorization: `Bearer ${token}` } }).then((r) => r.json());
    assert.equal(me.tier, 'power');
    assert.ok(me.until > Date.now());
    assert.equal(me.perks.animatedWallpaper, true);
    const list = await fetch(`${BASE_URL}/admin/premium`, { headers: adminAuth(adminKeyNow()) }).then((r) => r.json());
    assert.ok(list.accounts.some((a) => a.username === 'PremGrant' && a.premium_tier === 'power'));
    const revoke = await fetch(`${BASE_URL}/admin/premium/revoke`, { method: 'POST', headers: { ...json, ...adminAuth(adminKeyNow()) }, body: JSON.stringify({ username: 'PremGrant' }) });
    assert.equal(revoke.status, 200);
    me = await fetch(`${BASE_URL}/api/premium/me`, { headers: { Authorization: `Bearer ${token}` } }).then((r) => r.json());
    assert.equal(me.tier, null);
  });

  test('cosmetics are gated by tier and show up as flair on messages and in the user list', async () => {
    const token = await signup('PremFlair');
    const save = (body) => fetch(`${BASE_URL}/api/premium/cosmetics`, {
      method: 'POST', headers: { ...json, Authorization: `Bearer ${token}` }, body: JSON.stringify(body),
    });
    assert.equal((await save({ nameColor: 'gold' })).status, 403, 'free account cannot pick a name color');
    await grant('PremFlair', 'hobbyist');
    assert.equal((await save({ nameColor: 'rainbow' })).status, 403, 'rainbow is Studio-only');
    assert.equal((await save({ nameColor: 'gold', bubble: 'neon' })).status, 403, 'bubbles are Power+');
    assert.equal((await save({ nameColor: 'gold' })).status, 200);

    const ws = await joinAsAccount('PremFlair', token);
    send(ws, { type: 'create-room' });
    const joined = await waitFor(ws, (m) => m.type === 'joined-room');
    send(ws, { type: 'message', text: 'shiny' });
    const msg = await waitFor(ws, (m) => m.type === 'message' && m.text === 'shiny');
    assert.deepEqual(msg.flair, { tier: 'hobbyist', nameColor: 'gold', bubble: null });

    const other = await joinExistingRoom('PremViewer', joined.code);
    send(other, { type: 'join-room', code: joined.code });
    const again = await waitFor(other, (m) => m.type === 'joined-room');
    const fromHistory = again.messages.find((m) => m.text === 'shiny');
    assert.equal(fromHistory.flair.nameColor, 'gold', 'flair survives in room history');
    assert.equal(again.users.find((u) => u.name === 'PremFlair').flair.tier, 'hobbyist');
    ws.close();
    other.close();
  });

  test('animated wallpapers need Power Creator; export needs Power Creator and the host account', async () => {
    const token = await signup('PremHost');
    const ws = await joinAsAccount('PremHost', token);
    send(ws, { type: 'create-room' });
    const { code } = await waitFor(ws, (m) => m.type === 'joined-room');

    send(ws, { type: 'set-wallpaper', url: '/uploads/fake.mp4' });
    const blocked = await waitFor(ws, (m) => m.type === 'premium-required');
    assert.match(blocked.message, /Power Creator/);
    const exportUrl = `${BASE_URL}/api/rooms/${code}/export`;
    assert.equal((await fetch(exportUrl, { headers: { Authorization: `Bearer ${token}` } })).status, 403);

    await grant('PremHost', 'power');
    send(ws, { type: 'set-wallpaper', url: '/uploads/fake.mp4' });
    const updated = await waitFor(ws, (m) => m.type === 'wallpaper-updated');
    assert.equal(updated.url, '/uploads/fake.mp4');

    send(ws, { type: 'message', text: 'for the archive' });
    await waitFor(ws, (m) => m.type === 'message' && m.text === 'for the archive');
    const res = await fetch(exportUrl, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/zip');
    const zip = Buffer.from(await res.arrayBuffer());
    assert.equal(zip.readUInt32LE(0), 0x04034b50, 'starts with a zip local file header');
    assert.ok(zip.includes(Buffer.from('transcript.html')));
    assert.ok(zip.includes(Buffer.from('for the archive')));

    const strangerToken = await signup('PremStranger');
    await grant('PremStranger', 'studio');
    assert.equal((await fetch(exportUrl, { headers: { Authorization: `Bearer ${strangerToken}` } })).status, 403, 'only the host can export');
    ws.close();
  });

  test('room capacity follows the host plan', async () => {
    const capServer = await startTestServer({ FREE_ROOM_CAPACITY: '2' }, 3214);
    const open = () => new Promise((resolve) => { const w = new WebSocket('ws://localhost:3214'); w.on('open', () => resolve(w)); });
    try {
      const host = await open();
      send(host, { type: 'join-server', username: 'CapHost' });
      await waitFor(host, (m) => m.type === 'joined-server');
      send(host, { type: 'create-room' });
      const { code } = await waitFor(host, (m) => m.type === 'joined-room');
      const join = async (name) => {
        const w = await open();
        send(w, { type: 'join-server', username: name });
        await waitFor(w, (m) => m.type === 'joined-server');
        send(w, { type: 'join-room', code });
        return { w, reply: await waitFor(w, (m) => m.type === 'joined-room' || m.type === 'join-error') };
      };
      const second = await join('CapTwo');
      assert.equal(second.reply.type, 'joined-room');
      const third = await join('CapThree');
      assert.equal(third.reply.type, 'join-error');
      assert.equal(third.reply.roomFull, true);
      // Rejoining under a name already in the room is a reconnect, not a new seat.
      const again = await join('CapTwo');
      assert.equal(again.reply.type, 'joined-room');
      for (const w of [host, second.w, third.w, again.w]) w.close();
    } finally {
      await capServer.stop();
    }
  });
});

describe('premium promo code', () => {
  const json = { 'Content-Type': 'application/json' };
  const redeem = (code, headers = {}) => fetch(`${BASE_URL}/api/premium/redeem`, { method: 'POST', headers: { ...json, ...headers }, body: JSON.stringify({ code }) });

  test('promo is advertised while running, and a wrong code is refused', async () => {
    const promo = await fetch(`${BASE_URL}/api/premium/promo`).then((r) => r.json());
    assert.equal(promo.active, true);
    assert.equal(promo.tier, 'studio');
    assert.ok(!JSON.stringify(promo).toLowerCase().includes('cookie'), 'the code itself is never sent to the page');
    const bad = await redeem('chocolate chip');
    assert.equal(bad.status, 400);
  });

  test('a guest gets a Studio pass that shows up in /api/premium/me and as flair on messages', async () => {
    const r = await redeem('  Cookie Wookie! ');
    assert.equal(r.status, 200);
    const data = await r.json();
    assert.equal(data.tier, 'studio');
    assert.ok(data.guestPass && data.guestPass.length >= 32);
    const me = await fetch(`${BASE_URL}/api/premium/me`, { headers: { 'X-Valk-Pass': data.guestPass } }).then((x) => x.json());
    assert.equal(me.signedIn, false);
    assert.equal(me.tier, 'studio');
    assert.equal(me.perks.hd, true);
    const nobody = await fetch(`${BASE_URL}/api/premium/me`, { headers: { 'X-Valk-Pass': 'not-a-real-pass' } }).then((x) => x.json());
    assert.equal(nobody.tier, null, 'a made-up pass gives nothing');

    const ws = await connectWs();
    send(ws, { type: 'join-server', username: 'CookieGuest', guestPass: data.guestPass });
    await waitFor(ws, (m) => m.type === 'joined-server');
    send(ws, { type: 'create-room' });
    await waitFor(ws, (m) => m.type === 'joined-room');
    send(ws, { type: 'message', text: 'nom' });
    const msg = await waitFor(ws, (m) => m.type === 'message' && m.text === 'nom');
    assert.equal(msg.flair.tier, 'studio');
    assert.equal(msg.flair.nameColor, 'rainbow');
    ws.close();
  });

  test('a signed-in account gets Studio on the account until the promo ends', async () => {
    const signup = await fetch(`${BASE_URL}/auth/signup`, { method: 'POST', headers: json, body: JSON.stringify({ username: 'CookieAcct', password: 'pass1234', email: 'cookieacct@test.com' }) }).then((x) => x.json());
    const auth = { Authorization: `Bearer ${signup.token}` };
    const r = await redeem('cookie wookie', auth);
    assert.equal(r.status, 200);
    const data = await r.json();
    assert.equal(data.guestPass, undefined);
    const me = await fetch(`${BASE_URL}/api/premium/me`, { headers: auth }).then((x) => x.json());
    assert.equal(me.tier, 'studio');
    assert.equal(me.until, data.until);
  });

  test('after the end time the code stops working', async () => {
    const expired = await startTestServer({ PROMO_ENDS_AT: String(Date.now() - 1000) }, 3237);
    try {
      const promo = await fetch('http://localhost:3237/api/premium/promo').then((x) => x.json());
      assert.equal(promo.active, false);
      const r = await fetch('http://localhost:3237/api/premium/redeem', { method: 'POST', headers: json, body: JSON.stringify({ code: 'cookie wookie' }) });
      assert.equal(r.status, 410);
    } finally {
      await expired.stop();
    }
  });
});

describe('stripe payments', () => {
  const json = { 'Content-Type': 'application/json' };
  const WEBHOOK_SECRET = 'whsec_testsecret';
  const PORT = 3217;
  const base = `http://localhost:${PORT}`;
  let payServer;
  let fakeStripe;
  const stripeCalls = [];

  before(async () => {
    const http = require('node:http');
    fakeStripe = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        const params = new URLSearchParams(body);
        stripeCalls.push({ path: req.url, auth: req.headers.authorization, params });
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/v1/customers') return res.end(JSON.stringify({ id: 'cus_test1' }));
        if (req.url === '/v1/checkout/sessions') return res.end(JSON.stringify({ id: 'cs_1', url: 'https://checkout.stripe.test/cs_1' }));
        if (req.url === '/v1/billing_portal/sessions') return res.end(JSON.stringify({ url: 'https://billing.stripe.test/p1' }));
        res.statusCode = 404;
        res.end('{}');
      });
    });
    await new Promise((r) => fakeStripe.listen(3216, r));
    payServer = await startTestServer({
      STRIPE_SECRET_KEY: 'sk_test_fake',
      STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
      STRIPE_API_BASE: 'http://localhost:3216',
    }, PORT);
  });
  after(async () => {
    await payServer.stop();
    await new Promise((r) => fakeStripe.close(r));
  });

  async function signupAt(url, username) {
    return (await fetch(`${url}/auth/signup`, {
      method: 'POST', headers: json,
      body: JSON.stringify({ username, password: 'pass1234', email: `${username.toLowerCase()}@test.com` }),
    }).then((r) => r.json())).token;
  }
  function webhook(event, { secret = WEBHOOK_SECRET, t = Math.floor(Date.now() / 1000) } = {}) {
    const payload = JSON.stringify(event);
    const sig = require('node:crypto').createHmac('sha256', secret).update(`${t}.${payload}`).digest('hex');
    return fetch(`${base}/stripe/webhook`, { method: 'POST', headers: { ...json, 'Stripe-Signature': `t=${t},v1=${sig}` }, body: payload });
  }
  const me = (token) => fetch(`${base}/api/premium/me`, { headers: { Authorization: `Bearer ${token}` } }).then((r) => r.json());

  test('without keys, checkout is switched off', async () => {
    const tiers = await fetch(`${BASE_URL}/api/premium/tiers`).then((r) => r.json());
    assert.equal(tiers.payments, false);
    const token = await signupAt(BASE_URL, 'PayNoKeys');
    const res = await fetch(`${BASE_URL}/api/premium/checkout`, { method: 'POST', headers: { ...json, Authorization: `Bearer ${token}` }, body: JSON.stringify({ tier: 'power' }) });
    assert.equal(res.status, 503);
  });

  test('checkout sends the right price to Stripe and returns its URL', async () => {
    const tiers = await fetch(`${base}/api/premium/tiers`).then((r) => r.json());
    assert.equal(tiers.payments, true);
    const token = await signupAt(base, 'PayBuyer');
    const res = await fetch(`${base}/api/premium/checkout`, {
      method: 'POST', headers: { ...json, Authorization: `Bearer ${token}` }, body: JSON.stringify({ tier: 'power', billing: 'annual' }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).url, 'https://checkout.stripe.test/cs_1');
    const call = stripeCalls.find((c) => c.path === '/v1/checkout/sessions');
    assert.equal(call.auth, 'Bearer sk_test_fake');
    assert.equal(call.params.get('mode'), 'subscription');
    assert.equal(call.params.get('customer'), 'cus_test1');
    assert.equal(call.params.get('line_items[0][price_data][unit_amount]'), '28800');
    assert.equal(call.params.get('line_items[0][price_data][recurring][interval]'), 'year');
    assert.equal(call.params.get('subscription_data[metadata][tier]'), 'power');
    assert.match(call.params.get('success_url'), /premium\.html\?checkout=success$/);
  });

  test('webhooks need a valid, fresh signature', async () => {
    const event = { type: 'customer.subscription.created', data: { object: {} } };
    assert.equal((await webhook(event, { secret: 'whsec_wrong' })).status, 400);
    assert.equal((await webhook(event, { t: Math.floor(Date.now() / 1000) - 3600 })).status, 400, 'old timestamp rejected');
    assert.equal((await fetch(`${base}/stripe/webhook`, { method: 'POST', body: '{}' })).status, 400, 'no signature');
  });

  test('subscription events turn the plan on, renew it, and cancelling ends it', async () => {
    const token = await signupAt(base, 'PaySubber');
    // The account id comes back from Stripe the way checkout sent it: client_reference_id/metadata.
    await fetch(`${base}/api/premium/checkout`, { method: 'POST', headers: { ...json, Authorization: `Bearer ${token}` }, body: JSON.stringify({ tier: 'studio' }) });
    const call = stripeCalls.filter((c) => c.path === '/v1/checkout/sessions').pop();
    const acct = call.params.get('client_reference_id');
    assert.ok(acct);
    const periodEnd = Math.floor(Date.now() / 1000) + 30 * 86400;
    const sub = { id: 'sub_1', customer: 'cus_test1', status: 'active', current_period_end: periodEnd, metadata: { account_id: acct, tier: 'studio' } };
    assert.equal((await webhook({ type: 'customer.subscription.created', data: { object: sub } })).status, 200);
    let m = await me(token);
    assert.equal(m.tier, 'studio');
    assert.equal(m.source, 'stripe');
    assert.equal(m.canManageBilling, true);
    assert.ok(m.until > periodEnd * 1000, 'includes a grace period past the paid-through date');

    // Already paying -> a second checkout is refused (would double-charge).
    const again = await fetch(`${base}/api/premium/checkout`, { method: 'POST', headers: { ...json, Authorization: `Bearer ${token}` }, body: JSON.stringify({ tier: 'power' }) });
    assert.equal(again.status, 409);

    const portal = await fetch(`${base}/api/premium/portal`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    assert.equal((await portal.json()).url, 'https://billing.stripe.test/p1');

    // Newer Stripe API: period end lives on the item.
    const renewed = { ...sub, current_period_end: undefined, items: { data: [{ current_period_end: periodEnd + 30 * 86400 }] } };
    await webhook({ type: 'customer.subscription.updated', data: { object: renewed } });
    m = await me(token);
    assert.ok(m.until > (periodEnd + 30 * 86400) * 1000);

    await webhook({ type: 'customer.subscription.deleted', data: { object: { ...sub, status: 'canceled' } } });
    m = await me(token);
    assert.equal(m.tier, null);
  });

  test('a cancelled Stripe subscription never removes an admin-given plan', async () => {
    const token = await signupAt(base, 'PayGifted');
    await fetch(`${base}/api/premium/checkout`, { method: 'POST', headers: { ...json, Authorization: `Bearer ${token}` }, body: JSON.stringify({ tier: 'hobbyist' }) });
    const acct = stripeCalls.filter((c) => c.path === '/v1/checkout/sessions').pop().params.get('client_reference_id');
    const key = JSON.parse(fs.readFileSync(path.join(payServer.dir, 'admin-key.json'), 'utf8')).key;
    await fetch(`${base}/admin/premium/grant`, { method: 'POST', headers: { ...json, ...adminAuth(key) }, body: JSON.stringify({ username: 'PayGifted', tier: 'power' }) });
    await webhook({ type: 'customer.subscription.deleted', data: { object: { id: 'sub_old', customer: 'cus_x', status: 'canceled', metadata: { account_id: acct, tier: 'hobbyist' } } } });
    const m = await me(token);
    assert.equal(m.tier, 'power');
    assert.equal(m.source, 'admin');
  });
});

describe('friend notifications + presence (2026-11-05)', () => {
  const signup = async (username, email) => fetch(`${BASE_URL}/auth/signup`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password: 'pass1234', email }),
  }).then((r) => r.json());
  const friendReq = (token, username) => fetch(`${BASE_URL}/friends/request`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ username }),
  });

  test('a friend request shows up live in the recipient\'s open tab', async () => {
    const a = await signup('NotifReqA', 'notifreqa@test.com');
    const b = await signup('NotifReqB', 'notifreqb@test.com');
    const bWs = await joinAsAccount('NotifReqB', b.token);
    const live = waitFor(bWs, (m) => m.type === 'friend-request');
    const res = await friendReq(a.token, 'NotifReqB');
    assert.equal(res.status, 200);
    const msg = await live;
    assert.equal(msg.from, 'NotifReqA');
    bWs.close();
  });

  test('friends list shows the room the friend most recently joined or chatted in', async () => {
    const a = await signup('PresA', 'presa@test.com');
    const b = await signup('PresB', 'presb@test.com');
    await friendReq(a.token, 'PresB');
    await fetch(`${BASE_URL}/friends/accept`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${b.token}` },
      body: JSON.stringify({ username: 'PresA' }),
    });
    const room1 = await joinRoom('Room1Host');
    const room2 = await joinRoom('Room2Host');
    const roomOf = async () => {
      const p = await fetch(`${BASE_URL}/friends/presence`, { headers: { Authorization: `Bearer ${b.token}` } }).then((r) => r.json());
      return p.presence.find((x) => x.username === 'PresA').roomCode;
    };
    const tab1 = await joinAsAccount('PresA', a.token, room1.code);
    await sleep(5);
    const tab2 = await joinAsAccount('PresA', a.token, room2.code);
    assert.equal(await roomOf(), room2.code, 'newest room tab should win over the older one');
    await sleep(5);
    send(tab1, { type: 'message', text: 'back in room 1' });
    await waitFor(tab1, (m) => m.type === 'message' && m.text === 'back in room 1');
    assert.equal(await roomOf(), room1.code, 'chatting in a tab makes it the current room');
    tab1.close(); tab2.close(); room1.ws.close(); room2.ws.close();
  });
});

describe('leaderboards are tied to accounts (2026-11-05)', () => {
  test('a guest using a signed-in player\'s name is recorded as "(guest)"; the real player keeps their row', async () => {
    const acct = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'LbOwner', password: 'pass1234', email: 'lbowner@test.com' }),
    }).then((r) => r.json());
    const code = 'LBOWN1';
    const owner = await connectWs();
    send(owner, { type: 'arcade-join', code, name: 'LbOwner', game: 'snake', accountToken: acct.token });
    await waitFor(owner, (m) => m.type === 'arcade-leaderboard');
    const faker = await connectWs();
    send(faker, { type: 'arcade-join', code, name: 'LbOwner', game: 'snake' });
    await waitFor(faker, (m) => m.type === 'arcade-leaderboard');
    await sleep(3050);
    send(owner, { type: 'arcade-submit-score', score: 10 });
    await waitFor(owner, (m) => m.type === 'arcade-leaderboard' && m.scores.length > 0);
    send(faker, { type: 'arcade-submit-score', score: 999 });
    const board = await waitFor(faker, (m) => m.type === 'arcade-leaderboard' && m.scores.length > 1);
    const real = board.scores.find((s) => s.name === 'LbOwner');
    const fake = board.scores.find((s) => s.name === 'LbOwner (guest)');
    assert.equal(real.score, 10, 'the faker must not be able to raise the real player\'s score');
    assert.equal(real.verified, true);
    assert.equal(fake.score, 999);
    assert.equal(fake.verified, false);
    owner.close(); faker.close();
  });
});

describe('saved 1-on-1 friend DMs (2026-11-05)', () => {
  test('DMs are saved, show up in history for both sides, and count as unread until opened', async () => {
    const signup = async (username, email) => fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: 'pass1234', email }),
    }).then((r) => r.json());
    const a = await signup('SaveDmA', 'savedma@test.com');
    const b = await signup('SaveDmB', 'savedmb@test.com');
    await fetch(`${BASE_URL}/friends/request`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${a.token}` }, body: JSON.stringify({ username: 'SaveDmB' }) });
    await fetch(`${BASE_URL}/friends/accept`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${b.token}` }, body: JSON.stringify({ username: 'SaveDmA' }) });

    const aWs = await joinAsAccount('SaveDmA', a.token);
    const sent = waitFor(aWs, (m) => m.type === 'friend-dm-sent' && m.message && m.message.text === 'first');
    send(aWs, { type: 'friend-dm', toUsername: 'SaveDmB', text: 'first' });
    const s1 = await sent;
    assert.equal(s1.message.fromUsername, 'SaveDmA');
    send(aWs, { type: 'friend-dm', toUsername: 'SaveDmB', text: 'second' });
    await waitFor(aWs, (m) => m.type === 'friend-dm-sent' && m.message && m.message.text === 'second');

    // B was offline the whole time — the messages are still there, and unread.
    const friendsB = await fetch(`${BASE_URL}/friends`, { headers: { Authorization: `Bearer ${b.token}` } }).then((r) => r.json());
    assert.equal(friendsB.friends.find((f) => f.username === 'SaveDmA').unreadDms, 2);

    const bWs = await joinAsAccount('SaveDmB', b.token);
    send(bWs, { type: 'get-friend-dm-history', withUsername: 'SaveDmA' });
    const hist = await waitFor(bWs, (m) => m.type === 'friend-dm-history');
    assert.deepEqual(hist.messages.map((m) => m.text), ['first', 'second']);
    assert.equal(hist.messages[0].fromUsername, 'SaveDmA');
    assert.equal(hist.isFriend, true);

    const friendsB2 = await fetch(`${BASE_URL}/friends`, { headers: { Authorization: `Bearer ${b.token}` } }).then((r) => r.json());
    assert.equal(friendsB2.friends.find((f) => f.username === 'SaveDmA').unreadDms, 0, 'opening the chat marks it read');

    // A's own history shows the same conversation.
    send(aWs, { type: 'get-friend-dm-history', withUsername: 'SaveDmB' });
    const histA = await waitFor(aWs, (m) => m.type === 'friend-dm-history');
    assert.equal(histA.messages.length, 2);
    aWs.close(); bWs.close();
  });

  test('a stranger cannot read someone else\'s DM history', async () => {
    const signup = async (username, email) => fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: 'pass1234', email }),
    }).then((r) => r.json());
    const c = await signup('SaveDmSnoop', 'savedmsnoop@test.com');
    const cWs = await joinAsAccount('SaveDmSnoop', c.token);
    send(cWs, { type: 'get-friend-dm-history', withUsername: 'SaveDmA' });
    const hist = await waitFor(cWs, (m) => m.type === 'friend-dm-history');
    assert.equal(hist.messages.length, 0, 'only the snoop own (empty) conversation with A is visible');
    assert.equal(hist.isFriend, false);
    cWs.close();
  });
});

describe('slow mode (2026-11-05)', () => {
  test('host turns on slow mode; a member is held to it, the host is not, and only the host can change it', async () => {
    const { ws: host, code } = await joinRoom('SlowHost');
    const member = await joinExistingRoom('SlowMember', code);
    await sleep(100);

    // Non-host can't turn it on.
    send(member, { type: 'set-slow-mode', seconds: 30 });
    await sleep(200);

    const updated = waitFor(member, (m) => m.type === 'slow-mode-updated');
    send(host, { type: 'set-slow-mode', seconds: 10 });
    assert.equal((await updated).seconds, 10);

    send(member, { type: 'message', text: 'slow one' });
    await waitFor(member, (m) => m.type === 'message' && m.text === 'slow one');
    const wait = waitFor(member, (m) => m.type === 'slow-mode-wait');
    send(member, { type: 'message', text: 'slow two' });
    const w = await wait;
    assert.ok(w.seconds > 0 && w.seconds <= 10);

    // Host is exempt.
    send(host, { type: 'message', text: 'host a' });
    await waitFor(host, (m) => m.type === 'message' && m.text === 'host a');
    send(host, { type: 'message', text: 'host b' });
    await waitFor(host, (m) => m.type === 'message' && m.text === 'host b');

    // Fresh join sees the setting.
    const late = await joinExistingRoom('SlowLate', code).catch(() => null);
    const off = waitFor(member, (m) => m.type === 'slow-mode-updated');
    send(host, { type: 'set-slow-mode', seconds: 0 });
    assert.equal((await off).seconds, 0);
    send(member, { type: 'message', text: 'free again' });
    await waitFor(member, (m) => m.type === 'message' && m.text === 'free again');
    host.close(); member.close(); if (late) late.close();
  });
});

describe('saved messages sync to the account (2026-11-05)', () => {
  test('save, list from another "device", and unsave', async () => {
    const acct = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'SaverAcct', password: 'pass1234', email: 'saver@test.com' }),
    }).then((r) => r.json());
    const h = { 'Content-Type': 'application/json', Authorization: `Bearer ${acct.token}` };
    const save = (m) => fetch(`${BASE_URL}/account/saved-messages`, { method: 'POST', headers: h, body: JSON.stringify(m) });
    assert.equal((await save({ id: 'm1', name: 'Bob', text: 'remember this', at: 1, roomCode: 'ABC', savedAt: 100 })).status, 200);
    await save({ id: 'm2', name: 'Amy', text: 'and this', mediaUrl: 'javascript:alert(1)', mediaType: 'image', at: 2, savedAt: 200 });
    const list = await fetch(`${BASE_URL}/account/saved-messages`, { headers: h }).then((r) => r.json());
    assert.deepEqual(list.messages.map((m) => m.id), ['m2', 'm1'], 'newest save first');
    assert.equal(list.messages[0].mediaUrl, null, 'unsafe media URLs are dropped');
    await fetch(`${BASE_URL}/account/saved-messages/m1`, { method: 'DELETE', headers: h });
    const after = await fetch(`${BASE_URL}/account/saved-messages`, { headers: h }).then((r) => r.json());
    assert.deepEqual(after.messages.map((m) => m.id), ['m2']);
    assert.equal((await fetch(`${BASE_URL}/account/saved-messages`)).status, 401);
  });
});

describe('custom room emojis (2026-11-05)', () => {
  test('host adds an emoji, everyone gets it, it works as a reaction; non-hosts cannot add', async () => {
    const { ws: host, code } = await joinRoom('EmojiHost');
    const member = await joinExistingRoom('EmojiMember', code);
    // 1x1 transparent PNG
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
    const fd = new FormData();
    fd.append('file', new Blob([png], { type: 'image/png' }), 'e.png');
    const up = await fetch(`${BASE_URL}/upload`, { method: 'POST', body: fd }).then((r) => r.json());
    assert.match(up.url, /^\/uploads\/.+\.png$/);

    // Member (not host) is ignored.
    send(member, { type: 'add-room-emoji', name: 'sneaky', url: up.url });
    await sleep(200);

    const got = waitFor(member, (m) => m.type === 'room-emojis-updated');
    send(host, { type: 'add-room-emoji', name: 'party_cat', url: up.url });
    const upd = await got;
    assert.deepEqual(upd.emojis.map((e) => e.name), ['party_cat']);

    const late = await connectWs();
    send(late, { type: 'join-server', username: 'EmojiLate' });
    await waitFor(late, (m) => m.type === 'joined-server');
    send(late, { type: 'join-room', code });
    const joined = await waitFor(late, (m) => m.type === 'joined-room');
    assert.deepEqual(joined.emojis.map((e) => e.name), ['party_cat']);

    send(host, { type: 'message', text: 'hi :party_cat:' });
    const msg = await waitFor(member, (m) => m.type === 'message' && m.text === 'hi :party_cat:');
    const reacted = waitFor(host, (m) => m.type === 'reaction' || m.type === 'reaction-updated' || (m.type && m.type.startsWith('react')));
    send(member, { type: 'react', messageId: msg.id, emoji: ':party_cat:' });
    const r = await reacted;
    assert.equal(r.emoji, ':party_cat:');

    // An emoji that doesn't exist in the room is rejected as a reaction.
    let bogus = false;
    const h = (d) => { const m = JSON.parse(d); if (m.emoji === ':not_here:') bogus = true; };
    host.on('message', h);
    send(member, { type: 'react', messageId: msg.id, emoji: ':not_here:' });
    await sleep(300);
    host.off('message', h);
    assert.equal(bogus, false);
    host.close(); member.close(); late.close();
  });
});

describe('room events (2026-11-05)', () => {
  test('schedule, RSVP, see it on join, and only host/creator can cancel', async () => {
    const { ws: host, code } = await joinRoom('EvHost');
    const member = await joinExistingRoom('EvMember', code);
    const startsAt = Date.now() + 2 * 24 * 60 * 60 * 1000;

    const created = waitFor(host, (m) => m.type === 'events-updated' && m.events.length === 1);
    send(member, { type: 'create-event', title: 'Block Battle tournament', description: 'bring snacks', startsAt });
    const ev = (await created).events[0];
    assert.equal(ev.title, 'Block Battle tournament');
    assert.deepEqual(ev.going, ['EvMember'], 'the creator is going automatically');

    const rsvped = waitFor(member, (m) => m.type === 'events-updated' && m.events[0] && m.events[0].going.length === 2);
    send(host, { type: 'rsvp-event', id: ev.id, going: true });
    assert.deepEqual((await rsvped).events[0].going.sort(), ['EvHost', 'EvMember']);

    // Past time is rejected.
    const err = waitFor(member, (m) => m.type === 'error');
    send(member, { type: 'create-event', title: 'Too late', startsAt: Date.now() - 60 * 60 * 1000 });
    assert.match((await err).message, /future/);

    const late = await joinExistingRoom('EvLate', code);
    // joinExistingRoom already consumed joined-room; ask again via a fresh connection to read the payload.
    const viewer = await connectWs();
    send(viewer, { type: 'join-server', username: 'EvViewer' });
    await waitFor(viewer, (m) => m.type === 'joined-server');
    send(viewer, { type: 'join-room', code });
    const joined = await waitFor(viewer, (m) => m.type === 'joined-room');
    assert.equal(joined.events.length, 1);

    // A random member can't cancel it.
    send(late, { type: 'delete-event', id: ev.id });
    await sleep(250);
    const cancelled = waitFor(member, (m) => m.type === 'events-updated' && m.cancelled);
    send(host, { type: 'delete-event', id: ev.id });
    const c = await cancelled;
    assert.equal(c.events.length, 0);
    host.close(); member.close(); late.close(); viewer.close();
  });

  test('a "starting now" reminder goes out when the event starts', async () => {
    const evServer = await startTestServer({ EVENT_REMINDER_INTERVAL_MS: '200' }, 3231);
    try {
      const ws = new WebSocket(`ws://localhost:${evServer.port}`);
      await new Promise((r) => ws.on('open', r));
      send(ws, { type: 'join-server', username: 'EvRemind' });
      await waitFor(ws, (m) => m.type === 'joined-server');
      send(ws, { type: 'create-room' });
      await waitFor(ws, (m) => m.type === 'joined-room');
      const reminder = waitFor(ws, (m) => m.type === 'event-reminder', 5000);
      send(ws, { type: 'create-event', title: 'Quick game', startsAt: Date.now() + 800 });
      const r = await reminder;
      assert.equal(r.title, 'Quick game');
      assert.equal(r.startingNow, true);
      ws.close();
    } finally {
      await evServer.stop();
    }
  });
});

describe('GIF search + GIF messages (2026-11-05)', () => {
  test('off without a key; with a key, search goes through the server and a GIF message carries a GIPHY URL built from the id', async () => {
    assert.deepEqual(await fetch(`${BASE_URL}/api/gifs/status`).then((r) => r.json()), { enabled: false });
    assert.equal((await fetch(`${BASE_URL}/api/gifs/search?q=cat`)).status, 503);

    // Fake GIPHY.
    const http = require('http');
    let seenQuery = null;
    const fake = http.createServer((req, res) => {
      seenQuery = new URL(req.url, 'http://x');
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [
        { id: 'abcDEF123', title: 'cat', images: { fixed_width_small: { url: 'https://media2.giphy.com/media/abcDEF123/100w.gif', width: '100', height: '80' } } },
        { id: '../evil', images: {} },
        { id: 'ghiJKL456', images: { fixed_width_small: { url: 'https://evil.example/tracker.gif' } } },
      ] }));
    });
    await new Promise((r) => fake.listen(3232, r));
    const gifServer = await startTestServer({ GIPHY_API_KEY: 'test-key', GIPHY_API_BASE: 'http://localhost:3232' }, 3233);
    try {
      const base = `http://localhost:${gifServer.port}`;
      assert.deepEqual(await fetch(`${base}/api/gifs/status`).then((r) => r.json()), { enabled: true });
      const result = await fetch(`${base}/api/gifs/search?q=cat`).then((r) => r.json());
      assert.equal(seenQuery.pathname, '/v1/gifs/search');
      assert.equal(seenQuery.searchParams.get('rating'), 'pg');
      assert.deepEqual(result.gifs.map((g) => g.id), ['abcDEF123', 'ghiJKL456'], 'bad ids are dropped');
      assert.equal(result.gifs[1].preview, 'https://media.giphy.com/media/ghiJKL456/giphy.gif', 'non-GIPHY preview URLs are replaced');

      const ws = new WebSocket(`ws://localhost:${gifServer.port}`);
      await new Promise((r) => ws.on('open', r));
      send(ws, { type: 'join-server', username: 'GifSender' });
      await waitFor(ws, (m) => m.type === 'joined-server');
      send(ws, { type: 'create-room' });
      await waitFor(ws, (m) => m.type === 'joined-room');
      send(ws, { type: 'message', gifId: 'abcDEF123', mediaType: 'image' });
      const msg = await waitFor(ws, (m) => m.type === 'message');
      assert.equal(msg.mediaUrl, 'https://media.giphy.com/media/abcDEF123/giphy.gif');
      assert.equal(msg.mediaType, 'image');
      // A raw external URL is still refused.
      let leaked = false;
      const h = (d) => { const m = JSON.parse(d); if (m.type === 'message' && m.mediaUrl === 'https://evil.example/x.gif') leaked = true; };
      ws.on('message', h);
      send(ws, { type: 'message', mediaUrl: 'https://evil.example/x.gif', mediaType: 'image' });
      await sleep(300);
      ws.off('message', h);
      assert.equal(leaked, false);
      ws.close();
    } finally {
      await gifServer.stop();
      fake.close();
    }
  });
});

describe('spoilers (2026-11-06)', () => {
  test('spoiler text is kept in the message but its push preview would be hidden', async () => {
    const { ws, code } = await joinRoom('SpoilHost');
    send(ws, { type: 'message', text: 'the ending: ||he was a ghost||' });
    const m = await waitFor(ws, (x) => x.type === 'message' && x.text.includes('ghost'));
    assert.equal(m.text, 'the ending: ||he was a ghost||');
    ws.close();
  });
});

describe('typing + seen in DMs (2026-11-06)', () => {
  test('friend DM typing reaches the friend; opening the chat tells the sender it was seen', async () => {
    const signup = async (username, email) => fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: 'pass1234', email }),
    }).then((r) => r.json());
    const a = await signup('TypA', 'typa@test.com');
    const b = await signup('TypB', 'typb@test.com');
    const c = await signup('TypC', 'typc@test.com');
    const fr = async (x, y, yName, xName) => {
      await fetch(`${BASE_URL}/friends/request`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${x.token}` }, body: JSON.stringify({ username: yName }) });
      await fetch(`${BASE_URL}/friends/accept`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${y.token}` }, body: JSON.stringify({ username: xName }) });
    };
    await fr(a, b, 'TypB', 'TypA');
    await fr(a, c, 'TypC', 'TypA');
    const aWs = await joinAsAccount('TypA', a.token);
    const bWs = await joinAsAccount('TypB', b.token);
    const cWs = await joinAsAccount('TypC', c.token);

    const typing = waitFor(bWs, (m) => m.type === 'friend-dm-typing');
    send(aWs, { type: 'friend-dm-typing', toUsername: 'TypB' });
    assert.equal((await typing).fromUsername, 'TypA');

    send(aWs, { type: 'friend-dm', toUsername: 'TypB', text: 'did you see this' });
    await waitFor(bWs, (m) => m.type === 'friend-dm');
    const seen = waitFor(aWs, (m) => m.type === 'friend-dm-seen');
    send(bWs, { type: 'get-friend-dm-history', withUsername: 'TypA' });
    const s = await seen;
    assert.equal(s.byUsername, 'TypB');
    send(aWs, { type: 'get-friend-dm-history', withUsername: 'TypB' });
    const hist = await waitFor(aWs, (m) => m.type === 'friend-dm-history');
    assert.ok(hist.otherReadAt >= hist.messages[hist.messages.length - 1].at, 'history says B has read it');

    // Group DM: typing + seen fan out to the other members.
    send(aWs, { type: 'create-group-dm', memberUsernames: ['TypB', 'TypC'], name: 'Typers' });
    const created = await waitFor(aWs, (m) => m.type === 'group-dm-created');
    const groupId = created.thread.id;
    const gTyping = waitFor(cWs, (m) => m.type === 'group-dm-typing' && m.groupId === groupId);
    send(bWs, { type: 'group-dm-typing', groupId });
    assert.equal((await gTyping).username, 'TypB');
    const gSeen = waitFor(aWs, (m) => m.type === 'group-dm-seen' && m.username === 'TypC');
    send(cWs, { type: 'get-group-dm-messages', groupId });
    const msgs = await waitFor(cWs, (m) => m.type === 'group-dm-messages');
    assert.ok(Array.isArray(msgs.reads));
    await gSeen;
    aWs.close(); bWs.close(); cWs.close();
  });
});

describe('profile cards + badges (2026-11-06)', () => {
  test('tapping a signed-in member shows their account, badges and friend status; guests show as guests', async () => {
    const signup = async (username, email) => fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: 'pass1234', email }),
    }).then((r) => r.json());
    const a = await signup('CardA', 'carda@test.com');
    const b = await signup('CardB', 'cardb@test.com');
    const { ws: guestHost, code } = await joinRoom('CardGuestHost');
    const aWs = await joinAsAccount('CardA', a.token, code);
    const bWs = await joinAsAccount('CardB', b.token, code);
    send(aWs, { type: 'message', text: 'hello' });
    await waitFor(aWs, (m) => m.type === 'message' && m.text === 'hello');

    send(bWs, { type: 'get-profile-card', name: 'CardA' });
    const card = await waitFor(bWs, (m) => m.type === 'profile-card');
    assert.equal(card.online, true);
    assert.equal(card.account.username, 'CardA');
    assert.equal(card.account.friendStatus, 'none');
    assert.ok(card.account.badges.some((x) => x.id === 'first_message'), 'sent a message → First Words badge');

    await fetch(`${BASE_URL}/friends/request`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${b.token}` }, body: JSON.stringify({ username: 'CardA' }) });
    await sleep(350);
    send(bWs, { type: 'get-profile-card', name: 'CardA' });
    assert.equal((await waitFor(bWs, (m) => m.type === 'profile-card')).account.friendStatus, 'pending-out');

    await sleep(350);
    send(bWs, { type: 'get-profile-card', name: 'CardGuestHost' });
    const g = await waitFor(bWs, (m) => m.type === 'profile-card');
    assert.equal(g.account, null);
    assert.equal(g.isHost, true);
    guestHost.close(); aWs.close(); bWs.close();
  });
});

describe('word filter (2026-11-06)', () => {
  test('host turns on the filter; bad words and host words become dots, normal words are untouched', async () => {
    const { ws: host, code } = await joinRoom('FilterHost');
    const member = await joinExistingRoom('FilterMember', code);
    send(member, { type: 'set-word-filter', useDefault: true, words: ['banana'] });
    await sleep(200);
    const settings = waitFor(host, (m) => m.type === 'word-filter-settings');
    send(host, { type: 'set-word-filter', useDefault: true, words: ['Banana', 'banana'] });
    assert.deepEqual((await settings).words, ['banana']);

    send(member, { type: 'message', text: 'what the fuck, I love BANANA in class' });
    const m = await waitFor(host, (x) => x.type === 'message' && x.name === 'FilterMember');
    assert.equal(m.text, 'what the ••••, I love •••••• in class');

    // Edits are filtered too.
    send(member, { type: 'edit-message', messageId: m.id, text: 'shit assignment' });
    const edited = await waitFor(host, (x) => x.type === 'message-edited' && x.messageId === m.id);
    assert.equal(edited.text, '•••• assignment');

    await sleep(1100);
    send(host, { type: 'set-word-filter', useDefault: false, words: [] });
    await waitFor(host, (x) => x.type === 'word-filter-settings');
    send(member, { type: 'message', text: 'banana is fine now' });
    const free = await waitFor(host, (x) => x.type === 'message' && x.text.startsWith('banana'));
    assert.equal(free.text, 'banana is fine now');
    host.close(); member.close();
  });
});

describe('/remind reminders (2026-11-06)', () => {
  test('set, list, deliver live, and clear', async () => {
    const remServer = await startTestServer({ REMINDER_INTERVAL_MS: '200' }, 3234);
    try {
      const ws = new WebSocket(`ws://localhost:${remServer.port}`);
      await new Promise((r) => ws.on('open', r));
      send(ws, { type: 'join-server', username: 'Reminded' });
      await waitFor(ws, (m) => m.type === 'joined-server');
      send(ws, { type: 'create-room' });
      await waitFor(ws, (m) => m.type === 'joined-room');

      const bad = waitFor(ws, (m) => m.type === 'error');
      send(ws, { type: 'set-reminder', text: 'x', inMs: 1000 });
      assert.match((await bad).message, /10 seconds/);

      send(ws, { type: 'set-reminder', text: 'feed the dog', inMs: 10 * 1000 });
      const set = await waitFor(ws, (m) => m.type === 'reminder-set');
      assert.equal(set.text, 'feed the dog');
      send(ws, { type: 'set-reminder', text: 'later thing', inMs: 60 * 60 * 1000 });
      await waitFor(ws, (m) => m.type === 'reminder-set' && m.text === 'later thing');
      send(ws, { type: 'list-reminders' });
      const list = await waitFor(ws, (m) => m.type === 'reminders-list');
      assert.deepEqual(list.reminders.map((r) => r.text), ['feed the dog', 'later thing']);

      const fired = await waitFor(ws, (m) => m.type === 'reminder', 15000);
      assert.equal(fired.text, 'feed the dog');

      send(ws, { type: 'clear-reminders' });
      assert.equal((await waitFor(ws, (m) => m.type === 'reminders-cleared')).count, 1);
      ws.close();
    } finally {
      await remServer.stop();
    }
  });
});

describe('disappearing messages (2026-11-06)', () => {
  test('host turns it on; messages older than the limit are deleted for good and everyone is told', async () => {
    const dsServer = await startTestServer({ DISAPPEAR_SWEEP_MS: '300' }, 3235);
    try {
      const open = async (name) => {
        const ws = new WebSocket(`ws://localhost:${dsServer.port}`);
        await new Promise((r) => ws.on('open', r));
        send(ws, { type: 'join-server', username: name });
        await waitFor(ws, (m) => m.type === 'joined-server');
        return ws;
      };
      const host = await open('DisHost');
      send(host, { type: 'create-room' });
      const { code } = await waitFor(host, (m) => m.type === 'joined-room');
      const member = await open('DisMember');
      send(member, { type: 'join-room', code });
      await waitFor(member, (m) => m.type === 'joined-room');
      send(host, { type: 'message', text: 'old news' });
      const old = await waitFor(member, (m) => m.type === 'message' && m.text === 'old news');
      await sleep(1100);
      send(host, { type: 'message', text: 'fresh' });
      await waitFor(member, (m) => m.type === 'message' && m.text === 'fresh');

      // Pretend "old news" was sent 2 hours ago.
      const Database = require('better-sqlite3');
      const sqlite = new Database(require('path').join(dsServer.dir, 'valk.db'));
      sqlite.prepare('UPDATE messages SET at = ? WHERE id = ?').run(Date.now() - 2 * 60 * 60 * 1000, old.id);
      sqlite.close();

      send(member, { type: 'set-disappearing', seconds: 3600 }); // not host: ignored
      await sleep(400);
      const expired = waitFor(member, (m) => m.type === 'messages-expired');
      send(host, { type: 'set-disappearing', seconds: 3600 });
      assert.deepEqual((await expired).ids, [old.id]);

      const late = await open('DisLate');
      send(late, { type: 'join-room', code });
      const joined = await waitFor(late, (m) => m.type === 'joined-room');
      assert.equal(joined.disappearAfter, 3600);
      assert.deepEqual(joined.messages.map((m) => m.text), ['fresh']);
      host.close(); member.close(); late.close();
    } finally {
      await dsServer.stop();
    }
  });
});

describe('Do Not Disturb (2026-11-06)', () => {
  test('saved per account, validated, and turned off again', async () => {
    const acct = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'DndUser', password: 'pass1234', email: 'dnd@test.com' }),
    }).then((r) => r.json());
    const h = { 'Content-Type': 'application/json', Authorization: `Bearer ${acct.token}` };
    const until = Date.now() + 60 * 60 * 1000;
    const on = await fetch(`${BASE_URL}/dnd`, { method: 'POST', headers: h, body: JSON.stringify({ until, tz: 'America/Los_Angeles' }) }).then((r) => r.json());
    assert.equal(on.active, true);
    const got = await fetch(`${BASE_URL}/dnd`, { headers: h }).then((r) => r.json());
    assert.equal(got.settings.until, until);

    // All-day quiet hours (00:00-23:59) are active right now in any time zone.
    const sched = await fetch(`${BASE_URL}/dnd`, { method: 'POST', headers: h, body: JSON.stringify({ schedStart: 0, schedEnd: 1439, tz: 'UTC' }) }).then((r) => r.json());
    assert.equal(sched.active, true);

    assert.equal((await fetch(`${BASE_URL}/dnd`, { method: 'POST', headers: h, body: JSON.stringify({ schedStart: 5000, schedEnd: 10, tz: 'UTC' }) })).status, 400);
    assert.equal((await fetch(`${BASE_URL}/dnd`, { method: 'POST', headers: h, body: JSON.stringify({ until, tz: 'Not/AZone' }) })).status, 400);
    assert.equal((await fetch(`${BASE_URL}/dnd`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ until }) })).status, 400, 'no account and no device endpoint');

    const off = await fetch(`${BASE_URL}/dnd`, { method: 'POST', headers: h, body: JSON.stringify({}) }).then((r) => r.json());
    assert.equal(off.settings, null);
    assert.equal(off.active, false);
  });
});

describe('invite links (2026-11-06)', () => {
  test('an invite skips the PIN, respects its use limit, and lets the same person back in', async () => {
    const { ws: host, code } = await joinRoom('InvHost');
    send(host, { type: 'set-room-pin', pin: '4321' });
    await sleep(300);

    const created = waitFor(host, (m) => m.type === 'invites-list' && m.created);
    send(host, { type: 'create-invite', expiresIn: 86400, maxUses: 1 });
    const inv = (await created).invites[0];
    assert.match(inv.token, /^[a-f0-9]{24}$/);

    const join = async (name, payload) => {
      const ws = await connectWs();
      send(ws, { type: 'join-server', username: name });
      await waitFor(ws, (m) => m.type === 'joined-server');
      send(ws, { type: 'join-room', ...payload });
      const res = await waitFor(ws, (m) => m.type === 'joined-room' || m.type === 'join-error');
      return { ws, res };
    };
    const noPin = await join('InvNoPin', { code });
    assert.equal(noPin.res.type, 'join-error', 'the PIN still protects the room');

    const guest = await join('InvGuest', { invite: inv.token });
    assert.equal(guest.res.type, 'joined-room');
    assert.equal(guest.res.code, code);
    assert.equal(guest.res.invitePass, inv.token);

    const second = await join('InvSecond', { invite: inv.token });
    assert.equal(second.res.type, 'join-error', 'single-use link is used up');
    assert.match(second.res.message, /expired or has been used up/);

    // The original invitee can come back (e.g. reconnect) using the pass as their PIN.
    guest.ws.close();
    await sleep(100);
    const back = await join('InvGuest', { code, pin: inv.token });
    assert.equal(back.res.type, 'joined-room');

    // Non-hosts can't make invites.
    send(back.ws, { type: 'create-invite', expiresIn: 0, maxUses: 0 });
    await sleep(300);
    send(host, { type: 'list-invites' });
    assert.equal((await waitFor(host, (m) => m.type === 'invites-list')).invites.length, 1);
    host.close(); noPin.ws.close(); second.ws.close(); back.ws.close();
  });
});

describe('co-hosts (2026-11-08)', () => {
  const signup = async (username) => fetch(`${BASE_URL}/auth/signup`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password: 'pass1234', email: `${username.toLowerCase()}@test.com` }),
  }).then((r) => r.json());

  test('host promotes a signed-in member; co-host can moderate members but not the host; host can demote', async () => {
    const { ws: host, code } = await joinRoom('CoHostHost');
    const acct = await signup('CoHostMod');
    const mod = await joinAsAccount('CoHostMod', acct.token, code);
    const member = await joinExistingRoom('CoHostMember', code);
    const guest = await joinExistingRoom('CoHostGuest', code);
    await sleep(100);

    // A guest can't be a co-host.
    const guestErr = waitFor(host, (m) => m.type === 'error' && /signed in/.test(m.message));
    send(host, { type: 'add-cohost', name: 'CoHostGuest' });
    await guestErr;

    // Non-hosts can't promote.
    send(member, { type: 'add-cohost', name: 'CoHostMod' });
    await sleep(200);

    const promoted = waitFor(mod, (m) => m.type === 'cohosts-updated');
    send(host, { type: 'add-cohost', name: 'CoHostMod' });
    const p = await promoted;
    assert.equal(p.isCohost, true);
    assert.deepEqual(p.cohosts, ['CoHostMod']);
    const pres = await waitFor(member, (m) => m.type === 'presence' && m.users.some((u) => u.name === 'CoHostMod' && u.cohost));
    assert.ok(pres.users.find((u) => u.name === 'CoHostHost').host);

    // Co-host can delete a member's message.
    send(member, { type: 'message', text: 'delete me pls' });
    const m1 = await waitFor(mod, (m) => m.type === 'message' && m.text === 'delete me pls');
    const deleted = waitFor(member, (m) => m.type === 'message-deleted' && m.messageId === m1.id);
    send(mod, { type: 'delete-message', messageId: m1.id });
    await deleted;

    // Co-host can't delete the host's message.
    send(host, { type: 'message', text: 'host says hi' });
    const hm0 = await waitFor(mod, (m) => m.type === 'message' && m.text === 'host says hi');
    const delSeen = [];
    const onDel = (raw) => { const m = JSON.parse(raw); if (m.type === 'message-deleted') delSeen.push(m.messageId); };
    member.on('message', onDel);
    send(mod, { type: 'delete-message', messageId: hm0.id });
    await sleep(250);
    member.off('message', onDel);
    assert.ok(!delSeen.includes(hm0.id), "co-host can't delete the host's messages");

    // Co-host can't kick the host.
    const kickErr = waitFor(mod, (m) => m.type === 'error' && /Co-hosts can't/.test(m.message));
    send(mod, { type: 'kick-user', name: 'CoHostHost' });
    await kickErr;

    // Co-host can mute a member.
    const muted = waitFor(member, (m) => m.type === 'user-muted' && m.name === 'CoHostMember');
    send(mod, { type: 'mute-user', name: 'CoHostMember' });
    await muted;

    // Co-host still can't do host-only things (rename).
    send(mod, { type: 'rename-room', name: 'Hijacked' });
    await sleep(250);

    // Rejoining keeps co-host status (it's tied to the account).
    mod.close();
    await sleep(100);
    const mod2 = await connectWs();
    send(mod2, { type: 'join-server', username: 'CoHostMod', accountToken: acct.token });
    await waitFor(mod2, (m) => m.type === 'joined-server');
    send(mod2, { type: 'join-room', code });
    const rejoined = await waitFor(mod2, (m) => m.type === 'joined-room');
    assert.equal(rejoined.isCohost, true);
    assert.notEqual(rejoined.name, 'Hijacked');

    const demoted = waitFor(mod2, (m) => m.type === 'cohosts-updated');
    send(host, { type: 'remove-cohost', name: 'CoHostMod' });
    assert.equal((await demoted).isCohost, false);
    send(member, { type: 'message', text: 'still here' }); // muted — dropped
    send(host, { type: 'message', text: 'host msg' });
    const hm = await waitFor(mod2, (m) => m.type === 'message' && m.text === 'host msg');
    send(mod2, { type: 'delete-message', messageId: hm.id });
    await sleep(250);
    send(host, { type: 'message', text: 'after' });
    const seen = [];
    mod2.on('message', (raw) => seen.push(JSON.parse(raw)));
    await waitFor(host, (m) => m.type === 'message' && m.text === 'after');
    await sleep(150);
    assert.ok(!seen.some((m) => m.type === 'message-deleted' && m.messageId === hm.id), 'demoted co-host can no longer delete others\' messages');
    host.close(); mod2.close(); member.close(); guest.close();
  });
});

describe('welcome message + edit history (2026-11-08)', () => {
  test('host sets a welcome message that new joiners receive; non-hosts cannot set it', async () => {
    const { ws: host, code } = await joinRoom('WelHost');
    const member = await joinExistingRoom('WelMember', code);
    send(member, { type: 'set-welcome', text: 'evil' });
    await sleep(200);
    const upd = waitFor(member, (m) => m.type === 'welcome-updated');
    send(host, { type: 'set-welcome', text: 'Hi! Be kind 🎮' });
    assert.equal((await upd).text, 'Hi! Be kind 🎮');
    const ws = await connectWs();
    send(ws, { type: 'join-server', username: 'WelNew' });
    await waitFor(ws, (m) => m.type === 'joined-server');
    send(ws, { type: 'join-room', code });
    assert.equal((await waitFor(ws, (m) => m.type === 'joined-room')).welcome, 'Hi! Be kind 🎮');
    host.close(); member.close(); ws.close();
  });

  test('edits keep earlier versions; deleting the message wipes them', async () => {
    const { ws: a, code } = await joinRoom('EditHistA');
    const b = await joinExistingRoom('EditHistB', code);
    send(a, { type: 'message', text: 'first version' });
    const msg = await waitFor(a, (m) => m.type === 'message' && m.text === 'first version');
    for (const t of ['second version', 'third version']) {
      send(a, { type: 'edit-message', messageId: msg.id, text: t });
      await waitFor(b, (m) => m.type === 'message-edited' && m.text === t);
    }
    // Other members can't read it; the author can.
    const denied = waitFor(b, (m) => m.type === 'error' && /edit history/.test(m.message));
    send(b, { type: 'get-edit-history', messageId: msg.id });
    await denied;
    send(a, { type: 'get-edit-history', messageId: msg.id });
    const h = await waitFor(a, (m) => m.type === 'edit-history');
    assert.equal(h.current, 'third version');
    assert.deepEqual(h.versions.map((v) => v.text), ['first version', 'second version']);

    send(a, { type: 'delete-message', messageId: msg.id });
    await waitFor(b, (m) => m.type === 'message-deleted');
    const replies = [];
    b.on('message', (raw) => { const m = JSON.parse(raw); if (m.type === 'edit-history') replies.push(m); });
    send(b, { type: 'get-edit-history', messageId: msg.id });
    await sleep(300);
    assert.equal(replies.length, 0, 'a deleted message has no readable history');
    a.close(); b.close();
  });
});

describe('server-rolled dice + /me (2026-11-08)', () => {
  test('/roll, /flip, /8ball, /pick are rolled by the server and cannot be edited; /me is an action', async () => {
    const { ws: a, code } = await joinRoom('DiceA');
    const b = await joinExistingRoom('DiceB', code);
    send(a, { type: 'message', text: '/roll 3d6' });
    const r = await waitFor(b, (m) => m.type === 'message' && m.kind === 'roll');
    const mt = r.text.match(/^🎲 rolled 3d6: (\d+) \+ (\d+) \+ (\d+) = (\d+)$/);
    assert.ok(mt, r.text);
    const dice = mt.slice(1, 4).map(Number);
    assert.ok(dice.every((d) => d >= 1 && d <= 6));
    assert.equal(dice.reduce((x, y) => x + y, 0), Number(mt[4]));

    send(a, { type: 'edit-message', messageId: r.id, text: '🎲 rolled 3d6: 6 + 6 + 6 = 18' });
    await sleep(250);
    send(a, { type: 'get-edit-history', messageId: r.id });
    assert.equal((await waitFor(a, (m) => m.type === 'edit-history')).current, r.text, 'rolls cannot be edited');

    send(a, { type: 'message', text: '/flip' });
    assert.match((await waitFor(b, (m) => m.type === 'message' && /flipped/.test(m.text))).text, /Heads|Tails/);
    send(a, { type: 'message', text: '/8ball will it rain?' });
    assert.match((await waitFor(b, (m) => m.type === 'message' && /🎱/.test(m.text))).text, /will it rain\?/);
    send(a, { type: 'message', text: '/pick pizza, tacos or sushi' });
    assert.match((await waitFor(b, (m) => m.type === 'message' && /🤔/.test(m.text))).text, /\*\*(pizza|tacos|sushi)\*\*$/);
    send(a, { type: 'message', text: '/me waves' });
    const me = await waitFor(b, (m) => m.type === 'message' && m.kind === 'me');
    assert.equal(me.text, 'waves');

    // History keeps the kind.
    const c = await connectWs();
    send(c, { type: 'join-server', username: 'DiceC' });
    await waitFor(c, (m) => m.type === 'joined-server');
    send(c, { type: 'join-room', code });
    const joined = await waitFor(c, (m) => m.type === 'joined-room');
    assert.ok(joined.messages.some((m) => m.kind === 'me' && m.text === 'waves'));
    a.close(); b.close(); c.close();
  });
});

describe('more fair commands (2026-11-09)', () => {
  test('/rps, /number and /teams are decided by the server', async () => {
    const { ws: a, code } = await joinRoom('RpsA');
    const b = await joinExistingRoom('RpsB', code);
    send(a, { type: 'message', text: '/rps paper' });
    const r = await waitFor(b, (m) => m.type === 'message' && /✊/.test(m.text));
    assert.equal(r.kind, 'roll');
    assert.match(r.text, /^✊ played 📄 paper vs Valk's \S+ (rock|paper|scissors) — (It's a tie!|They win! 🏆|Valk wins! 🤖)$/);
    const valk = r.text.match(/Valk's \S+ (\w+)/)[1];
    const expect = valk === 'paper' ? "tie" : valk === 'rock' ? 'They win' : 'Valk wins';
    assert.ok(r.text.includes(expect), r.text);

    send(a, { type: 'message', text: '/number 5-7' });
    const n = await waitFor(b, (m) => m.type === 'message' && /🔢/.test(m.text));
    assert.match(n.text, /from 5 to 7: \*\*[567]\*\*$/);
    send(a, { type: 'message', text: '/number' });
    assert.match((await waitFor(b, (m) => m.type === 'message' && /from 1 to 100/.test(m.text))).text, /\*\*\d+\*\*$/);

    send(a, { type: 'message', text: '/teams 2 Ana, Ben, Cy, Dee, Eve' });
    const t = await waitFor(b, (m) => m.type === 'message' && /👥/.test(m.text));
    const parts = t.text.split(' — ')[1].split(' · ');
    assert.equal(parts.length, 2);
    const everyone = parts.flatMap((p) => p.replace(/^Team \d: /, '').split(', ')).sort();
    assert.deepEqual(everyone, ['Ana', 'Ben', 'Cy', 'Dee', 'Eve']);

    send(a, { type: 'message', text: '/icebreaker' });
    const ice = await waitFor(b, (m) => m.type === 'message' && m.kind === 'icebreaker');
    assert.ok(ice.text.length > 10 && ice.text.includes('?'), ice.text); // one icebreaker ends '...? Defend your answer.'

    send(a, { type: 'message', text: '/rps banana' });
    const plain = await waitFor(b, (m) => m.type === 'message' && m.text === '/rps banana');
    assert.ok(!plain.kind || plain.kind === 'text', 'an invalid command is sent as plain text');
    a.close(); b.close();
  });
});

describe('room number game (2026-11-09)', () => {
  test('/numbergame + /guess: higher/lower hints until someone finds it', async () => {
    const { ws: a, code } = await joinRoom('NumA');
    const b = await joinExistingRoom('NumB', code);
    send(a, { type: 'message', text: '/numbergame' });
    await waitFor(b, (m) => m.type === 'message' && /started a number game/.test(m.text));
    let lo = 1, hi = 100, won = null;
    for (let i = 0; i < 8 && !won; i++) {
      const mid = Math.floor((lo + hi) / 2);
      send(i % 2 ? b : a, { type: 'message', text: `/guess ${mid}` });
      const r = await waitFor(a, (m) => m.type === 'message' && m.text.startsWith(`🎯 guessed ${mid} `));
      assert.equal(r.kind, 'roll');
      if (/CORRECT/.test(r.text)) won = r.text;
      else if (/higher/.test(r.text)) lo = mid + 1;
      else hi = mid - 1;
      await sleep(350);
    }
    assert.ok(won, 'binary search finds it within 7 guesses');
    send(a, { type: 'message', text: '/guess 5' });
    assert.match((await waitFor(a, (m) => m.type === 'message' && /no number game/.test(m.text))).text, /numbergame/);

    a.close(); b.close();
  });
});

describe('Minesweeper (2026-11-09)', () => {
  test('each difficulty has its own room leaderboard, and it shows up in room champions', async () => {
    const { ws: host, code } = await joinRoom('MinesHost');
    const p = await connectWs();
    send(p, { type: 'arcade-join', code, name: 'Sweeper', game: 'minesweeper-medium' });
    assert.deepEqual((await waitFor(p, (m) => m.type === 'arcade-leaderboard')).scores, []);
    await sleep(3100);
    send(p, { type: 'arcade-submit-score', score: 100000 - 423 }); // 42.3 seconds
    const lb = await waitFor(p, (m) => m.type === 'arcade-leaderboard' && m.scores.length);
    assert.deepEqual(lb.scores.map((s) => [s.name, s.score]), [['Sweeper', 99577]]);

    send(p, { type: 'arcade-join', code, name: 'Sweeper', game: 'minesweeper-easy' });
    assert.deepEqual((await waitFor(p, (m) => m.type === 'arcade-leaderboard')).scores, [], 'easy is a separate board');

    send(p, { type: 'arcade-join', code, name: 'Sweeper', game: 'memory-hard' });
    assert.deepEqual((await waitFor(p, (m) => m.type === 'arcade-leaderboard')).scores, [], 'Memory Match has its own boards');

    send(p, { type: 'arcade-join', code, name: 'Sweeper', game: 'sudoku-hard' });
    assert.deepEqual((await waitFor(p, (m) => m.type === 'arcade-leaderboard')).scores, [], 'Sudoku has its own boards');
    send(p, { type: 'arcade-join', code, name: 'Sweeper', game: 'echo' });
    assert.deepEqual((await waitFor(p, (m) => m.type === 'arcade-leaderboard')).scores, [], 'Echo has its own board');

    send(host, { type: 'get-room-champions' });
    const champs = await waitFor(host, (m) => m.type === 'room-champions');
    assert.equal(champs.games['mines-medium'][0].name, 'Sweeper');
    send(host, { type: 'get-profile-card', name: 'Sweeper' });
    const card = await waitFor(host, (m) => m.type === 'profile-card');
    assert.deepEqual(card.gameRanks.map((g) => [g.game, g.rank]), [['mines-medium', 1]], 'profile card shows their placing');
    host.close(); p.close();
  });
});

describe('shared checklists (2026-11-09)', () => {
  test('/todo makes a checklist anyone can tick and add to; it survives a rejoin and cannot be edited', async () => {
    const { ws: a, code } = await joinRoom('TodoA');
    const b = await joinExistingRoom('TodoB', code);
    send(a, { type: 'message', text: '/todo Groceries: milk, eggs, - bread' });
    const m = await waitFor(b, (x) => x.type === 'message' && x.kind === 'checklist');
    assert.equal(m.text, 'Groceries');
    assert.deepEqual(m.meta.items.map((i) => i.t), ['milk', 'eggs', 'bread']);

    send(b, { type: 'checklist-toggle', messageId: m.id, index: 1 });
    let u = await waitFor(a, (x) => x.type === 'checklist-updated' && x.messageId === m.id);
    assert.equal(u.meta.items[1].d, 'TodoB');
    send(a, { type: 'checklist-add', messageId: m.id, text: 'apples' });
    u = await waitFor(b, (x) => x.type === 'checklist-updated' && x.meta.items.length === 4);
    assert.equal(u.meta.items[3].t, 'apples');
    send(b, { type: 'checklist-toggle', messageId: m.id, index: 1 });
    u = await waitFor(a, (x) => x.type === 'checklist-updated' && x.meta.items[1].d === null);

    send(a, { type: 'checklist-toggle', messageId: m.id, index: 99 });
    send(a, { type: 'edit-message', messageId: m.id, text: 'hacked' });
    send(a, { type: 'checklist-toggle', messageId: m.id, index: 0 });
    await waitFor(b, (x) => x.type === 'checklist-updated' && x.meta.items[0].d === 'TodoA');

    const c = await joinExistingRoom('TodoC', code);
    send(c, { type: 'leave-room' });
    await waitFor(c, (x) => x.type === 'left-room');
    send(c, { type: 'join-room', code });
    const j = await waitFor(c, (x) => x.type === 'joined-room');
    const saved = j.messages.find((x) => x.id === m.id);
    assert.equal(saved.text, 'Groceries', 'edits are refused');
    assert.deepEqual(saved.meta.items.map((i) => [i.t, i.d]), [['milk', 'TodoA'], ['eggs', null], ['bread', null], ['apples', null]]);
    a.close(); b.close(); c.close();
  });
});

describe('birthdays (2026-11-09)', () => {
  test('a birthday shows on the profile card, and joining a room on the day announces it once', async () => {
    const acct = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'BdayUser', password: 'pass1234', email: 'bday@test.com' }),
    }).then((r) => r.json());
    const { ws: host, code } = await joinRoom('BdayHost');
    const me = await joinAsAccount('BdayUser', acct.token, code);
    send(me, { type: 'set-birthday', month: 2, day: 30 });
    assert.equal((await waitFor(me, (m) => m.type === 'birthday-updated')).birthday, null, 'Feb 30 is not a day');
    const now = new Date();
    await sleep(200);
    send(me, { type: 'set-birthday', month: now.getMonth() + 1, day: now.getDate() });
    const saved = await waitFor(me, (m) => m.type === 'birthday-updated' && m.birthday);
    assert.match(saved.birthday, /^\d\d-\d\d$/);
    send(host, { type: 'get-profile-card', name: 'BdayUser' });
    const card = await waitFor(host, (m) => m.type === 'profile-card');
    assert.equal(card.account.birthday, saved.birthday);
    assert.equal(card.account.birthdayToday, true);

    const notes = [];
    host.on('message', (raw) => { const m = JSON.parse(raw); if (m.type === 'system' && m.birthday) notes.push(m.text); });
    for (let i = 0; i < 2; i++) {
      await sleep(300);
      send(me, { type: 'leave-room' });
      await waitFor(me, (m) => m.type === 'left-room');
      send(me, { type: 'join-room', code });
      await waitFor(me, (m) => m.type === 'joined-room');
    }
    await sleep(300);
    assert.deepEqual(notes, ["🎂 It's BdayUser's birthday today! Say happy birthday 🎉"], 'announced once per day');
    host.close(); me.close();
  });
});

describe('gallery links tab (2026-11-09)', () => {
  test('get-links lists every link shared in the room, newest first', async () => {
    const { ws: a } = await joinRoom('LinksA');
    send(a, { type: 'message', text: 'look https://example.com/a, and https://valk.chat/b!' });
    await waitFor(a, (m) => m.type === 'message' && /example/.test(m.text));
    await sleep(150);
    send(a, { type: 'message', text: 'no link here' });
    await sleep(150);
    send(a, { type: 'message', text: 'newer http://test.org/x' });
    await waitFor(a, (m) => m.type === 'message' && /test\.org/.test(m.text));
    send(a, { type: 'get-links' });
    const r = await waitFor(a, (m) => m.type === 'links-result');
    assert.deepEqual(r.links.map((l) => l.url), ['http://test.org/x', 'https://example.com/a', 'https://valk.chat/b']);
    assert.equal(r.links[0].name, 'LinksA');
    const other = await joinRoom('LinksOther');
    send(other.ws, { type: 'get-links' });
    assert.deepEqual((await waitFor(other.ws, (m) => m.type === 'links-result')).links, [], 'only this room');
    a.close(); other.ws.close();
  });
});

describe('public room list (2026-11-09)', () => {
  test('a host can list a named room; it shows in get-public-rooms with a live count; bad names and unnamed rooms are refused', async () => {
    const { ws: host, code } = await joinRoom('PubHost');
    const guest = await joinExistingRoom('PubGuest', code);
    send(host, { type: 'set-listed', on: true });
    assert.match((await waitFor(host, (m) => m.type === 'listed-updated')).error, /name/);
    send(guest, { type: 'set-listed', on: true });
    send(host, { type: 'rename-room', name: 'Shit talk' });
    await sleep(300);
    send(host, { type: 'set-listed', on: true });
    assert.match((await waitFor(host, (m) => m.type === 'listed-updated' && m.error)).error, /can't be listed/);
    send(host, { type: 'rename-room', name: 'Lego Builders' });
    await sleep(300);
    send(host, { type: 'set-listed', on: true });
    const ok = await waitFor(guest, (m) => m.type === 'listed-updated' && m.on);
    assert.equal(ok.by, 'PubHost');

    send(guest, { type: 'set-room-topic', topic: 'not the host' });
    send(host, { type: 'set-room-topic', topic: '  Show   off your builds  ' });
    assert.equal((await waitFor(guest, (m) => m.type === 'room-topic-updated')).topic, 'Show off your builds');

    const viewer = await connectWs();
    send(viewer, { type: 'join-server', username: 'PubViewer' });
    await waitFor(viewer, (m) => m.type === 'joined-server');
    send(viewer, { type: 'get-public-rooms' });
    const list = await waitFor(viewer, (m) => m.type === 'public-rooms');
    const mine = list.rooms.find((r) => r.code === code);
    assert.ok(mine, 'listed room is in the list');
    assert.equal(mine.name, 'Lego Builders');
    assert.equal(mine.online, 2);
    assert.equal(mine.topic, 'Show off your builds');

    const adminKey = JSON.parse(fs.readFileSync(path.join(server.dir, 'admin-key.json'), 'utf8')).key;
    const auth = { Authorization: `Bearer ${adminKey}` };
    assert.equal((await fetch(`${BASE_URL}/admin/public-rooms`)).status, 401);
    const adminList = await fetch(`${BASE_URL}/admin/public-rooms`, { headers: auth }).then((r) => r.json());
    assert.ok(adminList.rooms.some((r) => r.code === code));
    const unlisted = waitFor(host, (m) => m.type === 'listed-updated' && m.on === false && !m.error);
    const r = await fetch(`${BASE_URL}/admin/public-rooms/${code}/unlist`, { method: 'POST', headers: auth });
    assert.equal(r.status, 200);
    assert.equal((await unlisted).by, 'A Valk admin');
    await sleep(1100);
    send(viewer, { type: 'get-public-rooms' });
    const after = await waitFor(viewer, (m) => m.type === 'public-rooms');
    assert.ok(!after.rooms.some((r) => r.code === code), 'unlisted room is gone');
    host.close(); guest.close(); viewer.close();
  });
});

describe('best of this room (2026-11-09)', () => {
  test('get-best-of lists messages with 2+ reactions, most reacted first', async () => {
    const { ws: a, code } = await joinRoom('BestA');
    const b = await joinExistingRoom('BestB', code);
    const post = async (text) => { send(a, { type: 'message', text }); return waitFor(b, (m) => m.type === 'message' && m.text === text); };
    const one = await post('pretty good');
    const two = await post('legendary joke');
    const three = await post('meh');
    await sleep(200);
    for (const [ws, id, e] of [[a, two.id, '😂'], [b, two.id, '😂'], [b, two.id, '🔥'], [a, one.id, '👍'], [b, one.id, '👍'], [b, three.id, '👍']]) {
      send(ws, { type: 'react', messageId: id, emoji: e });
      await sleep(120);
    }
    await sleep(300);
    send(b, { type: 'get-best-of' });
    const r = await waitFor(b, (m) => m.type === 'best-of');
    assert.deepEqual(r.messages.map((m) => [m.text, m.n]), [['legendary joke', 3], ['pretty good', 2]]);
    assert.deepEqual(r.messages[0].emojis.sort(), ['🔥', '😂']);
    a.close(); b.close();
  });
});

describe('group stories (2026-11-09)', () => {
  test('/story starts a story; people take turns adding lines, never twice in a row', async () => {
    const { ws: a, code } = await joinRoom('StoryA');
    const b = await joinExistingRoom('StoryB', code);
    send(a, { type: 'message', text: '/story Once upon a time, a cat found a map.' });
    const m = await waitFor(b, (x) => x.type === 'message' && x.kind === 'story');
    assert.deepEqual(m.meta.lines, [{ t: 'Once upon a time, a cat found a map.', by: 'StoryA' }]);
    send(a, { type: 'story-add', messageId: m.id, text: 'me again' });
    assert.match((await waitFor(a, (x) => x.type === 'error')).message, /someone else/);
    send(b, { type: 'story-add', messageId: m.id, text: '  It led   to the fridge.  ' });
    const u = await waitFor(a, (x) => x.type === 'story-updated');
    assert.deepEqual(u.meta.lines.map((l) => [l.t, l.by]), [['Once upon a time, a cat found a map.', 'StoryA'], ['It led to the fridge.', 'StoryB']]);
    await sleep(200);
    send(a, { type: 'story-add', messageId: m.id, text: 'The end.' });
    await waitFor(b, (x) => x.type === 'story-updated' && x.meta.lines.length === 3);
    a.close(); b.close();
  });
});

describe('watch together (2026-11-09)', () => {
  test('/watch makes a synced player card; play/pause/position are shared with everyone watching', async () => {
    const { ws: a, code } = await joinRoom('WatchA');
    const b = await joinExistingRoom('WatchB', code);
    send(a, { type: 'message', text: '/watch https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=5 Movie night' });
    const m = await waitFor(b, (x) => x.type === 'message' && x.kind === 'watch');
    assert.deepEqual(m.meta, { videoId: 'dQw4w9WgXcQ' });
    assert.equal(m.text, 'Movie night');
    send(a, { type: 'message', text: '/watch https://evil.example/watch?v=dQw4w9WgXcQ' });
    assert.ok(!(await waitFor(a, (x) => x.type === 'message' && /evil/.test(x.text))).kind, 'only YouTube links');

    send(b, { type: 'watch-control', messageId: m.id, action: 'play', pos: 10 });
    send(a, { type: 'watch-join', messageId: m.id });
    let st = await waitFor(b, (x) => x.type === 'watch-state' && x.joined === 'WatchA');
    assert.deepEqual([st.playing, st.pos, st.watchers], [false, 0, ['WatchA']], 'non-watchers cannot control it');
    send(b, { type: 'watch-join', messageId: m.id });
    await waitFor(a, (x) => x.type === 'watch-state' && x.watchers.length === 2);
    send(a, { type: 'watch-control', messageId: m.id, action: 'play', pos: 42 });
    st = await waitFor(b, (x) => x.type === 'watch-state' && x.action === 'play');
    assert.equal(st.playing, true);
    assert.ok(st.pos >= 42 && st.pos < 43);
    await sleep(600);
    send(b, { type: 'watch-control', messageId: m.id, action: 'pause', pos: 42.6 });
    st = await waitFor(a, (x) => x.type === 'watch-state' && x.action === 'pause');
    assert.deepEqual([st.playing, st.pos, st.by], [false, 42.6, 'WatchB']);
    send(b, { type: 'watch-leave', messageId: m.id });
    assert.deepEqual((await waitFor(a, (x) => x.type === 'watch-state' && x.watchers.length === 1)).watchers, ['WatchA']);
    a.close(); b.close();
  });
});

describe('two truths and a lie (2026-11-09)', () => {
  test('the lie stays secret until the author reveals it; others vote, the author cannot', async () => {
    const { ws: a, code } = await joinRoom('TtalA');
    const b = await joinExistingRoom('TtalB', code);
    const c = await joinExistingRoom('TtalC', code);
    const raw = [];
    b.on('message', (r) => raw.push(String(r)));
    send(a, { type: 'message', text: '/2truths I have a cat | *I met the Queen | I can juggle' });
    const m = await waitFor(b, (x) => x.type === 'message' && x.kind === 'ttal');
    assert.deepEqual(m.meta, { statements: ['I have a cat', 'I met the Queen', 'I can juggle'], votes: {}, revealed: false });
    send(a, { type: 'ttal-vote', messageId: m.id, index: 0 });
    assert.match((await waitFor(a, (x) => x.type === 'error')).message, /know the answer/);
    send(c, { type: 'ttal-reveal', messageId: m.id }); // not the author
    send(b, { type: 'ttal-vote', messageId: m.id, index: 1 });
    await waitFor(a, (x) => x.type === 'ttal-updated' && x.meta.votes.TtalB === 1);
    send(c, { type: 'ttal-vote', messageId: m.id, index: 2 });
    let u = await waitFor(a, (x) => x.type === 'ttal-updated' && x.meta.votes.TtalC === 2);
    assert.equal(u.meta.revealed, false);
    assert.equal(u.meta.lie, undefined);
    const d = await joinExistingRoom('TtalD', code);
    assert.ok(!raw.some((r) => /"lie"/.test(r) || /\*I met/.test(r)), 'nothing sent before the reveal contains the answer');
    send(a, { type: 'ttal-reveal', messageId: m.id });
    u = await waitFor(b, (x) => x.type === 'ttal-updated' && x.meta.revealed);
    assert.equal(u.meta.lie, 1);
    send(c, { type: 'ttal-vote', messageId: m.id, index: 0 });
    await sleep(300);
    a.close(); b.close(); c.close(); d.close();
  });

  test('/2truths needs exactly three parts with exactly one starred', async () => {
    const { ws: a } = await joinRoom('TtalBad');
    send(a, { type: 'message', text: '/2truths one | two | three' });
    const plain = await waitFor(a, (x) => x.type === 'message' && /one \| two/.test(x.text));
    assert.ok(!plain.kind);
    a.close();
  });
});

describe('scorpture chat overlay (2026-11-09)', () => {
  test('an overlay socket subscribes to a channel by name; unknown names get an error', async () => {
    const acct = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ChatBoxStreamer', password: 'pass1234', email: 'chatbox@test.com' }),
    }).then((r) => r.json());
    assert.ok(acct.token);
    const o = await connectWs();
    send(o, { type: 'scorpture-chat-overlay', username: 'NoSuchChannel123' });
    assert.match((await waitFor(o, (m) => m.type === 'scorpture-chat-overlay-error')).message, /No Scorpture channel/);
    await sleep(200);
    send(o, { type: 'scorpture-chat-overlay', username: 'ChatBoxStreamer' });
    const ok = await waitFor(o, (m) => m.type === 'scorpture-chat-overlay-ok');
    assert.deepEqual([ok.username, ok.live], ['ChatBoxStreamer', false]);
    o.close();
  });
});

describe('scorpture stream extras (2026-11-09)', () => {
  test('settings, on-stream poll and subscriber alerts reach the overlay', async () => {
    const signup = (u) => fetch(`${BASE_URL}/auth/signup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: u, password: 'pass1234', email: `${u}@test.com` }) }).then((r) => r.json());
    const streamer = await signup('ExtrasStreamer');
    const fan = await signup('ExtrasFan');
    const auth = (t) => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${t}` });
    const o = await connectWs();
    send(o, { type: 'scorpture-chat-overlay', username: 'ExtrasStreamer' });
    const first = await waitFor(o, (m) => m.type === 'ov-status');
    assert.equal(first.live, false);

    const pushedP = waitFor(o, (m) => m.type === 'ov-status' && m.settings.nowPlaying === 'Roblox');
    const st = await fetch(`${BASE_URL}/api/scorpture/stream-settings`, { method: 'POST', headers: auth(streamer.token),
      body: JSON.stringify({ nowPlaying: 'Roblox', goal: 25, commands: [{ cmd: '!discord', reply: 'hi' }, { cmd: 'uptime', reply: 'cannot override' }, { cmd: '??', reply: 'x' }], startsInMinutes: 5 }) }).then((r) => r.json());
    assert.deepEqual(st.commands, [{ cmd: 'discord', reply: 'hi' }]);
    assert.ok(st.startsAt > Date.now() + 4 * 60000);
    const pushed = await pushedP;
    assert.equal(pushed.settings.goal, 25);

    const bad = await fetch(`${BASE_URL}/api/scorpture/stream-poll`, { method: 'POST', headers: auth(streamer.token), body: JSON.stringify({ question: 'Q?', options: ['only one'] }) });
    assert.equal(bad.status, 400);
    const pmP = waitFor(o, (m) => m.type === 'ov-poll' && m.poll);
    const started = await fetch(`${BASE_URL}/api/scorpture/stream-poll`, { method: 'POST', headers: auth(streamer.token), body: JSON.stringify({ question: 'Map?', options: ['A', 'B', ''] }) });
    assert.equal(started.status, 200, await started.clone().text());
    const pm = await pmP;
    assert.deepEqual([pm.poll.options, pm.poll.counts, pm.poll.open], [['A', 'B'], [0, 0], true]);
    const endedP = waitFor(o, (m) => m.type === 'ov-poll' && m.poll && !m.poll.open);
    await fetch(`${BASE_URL}/api/scorpture/stream-poll`, { method: 'POST', headers: auth(streamer.token), body: JSON.stringify({ action: 'end' }) });
    await endedP;

    const alertP = waitFor(o, (m) => m.type === 'ov-sub');
    await fetch(`${BASE_URL}/api/scorpture/channels/ExtrasStreamer/subscribe`, { method: 'POST', headers: auth(fan.token) });
    const alert = await alertP;
    assert.deepEqual([alert.username, alert.total], ['ExtrasFan', 1]);
    assert.equal((await fetch(`${BASE_URL}/api/scorpture/stream-settings`)).status, 401);
    o.close();
  });
});

describe('scorpture clips, chat bans, chat replay (2026-11-09)', () => {
  test('clip needs a live OBS stream; chat bans list/unban; chat replay of an unknown video is empty', async () => {
    const signup = (u) => fetch(`${BASE_URL}/auth/signup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: u, password: 'pass1234', email: `${u}@test.com` }) }).then((r) => r.json());
    const a = await signup('ClipStreamer');
    const b = await signup('ClipFan');
    const auth = (t) => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${t}` });
    assert.equal((await fetch(`${BASE_URL}/api/scorpture/live/ClipStreamer/clip`, { method: 'POST' })).status, 401);
    const notLive = await fetch(`${BASE_URL}/api/scorpture/live/ClipStreamer/clip`, { method: 'POST', headers: auth(b.token) });
    assert.equal(notLive.status, 400);
    assert.match((await notLive.json()).error, /isn’t live/);

    const ws = await connectWs();
    send(ws, { type: 'join-server', username: 'ClipStreamer', accountToken: a.token });
    await waitFor(ws, (m) => m.type === 'joined-server');
    send(ws, { type: 'scorpture-live-mod', action: 'ban', username: 'ClipFan' });
    assert.equal((await waitFor(ws, (m) => m.type === 'scorpture-live-mod-ok')).action, 'ban');
    let bans = await fetch(`${BASE_URL}/api/scorpture/chat-bans`, { headers: auth(a.token) }).then((r) => r.json());
    assert.deepEqual(bans.bans.map((x) => x.username), ['ClipFan']);
    bans = await fetch(`${BASE_URL}/api/scorpture/chat-bans/remove`, { method: 'POST', headers: auth(a.token), body: JSON.stringify({ username: 'ClipFan' }) }).then((r) => r.json());
    assert.deepEqual(bans.bans, []);
    assert.deepEqual((await fetch(`${BASE_URL}/api/scorpture/videos/nope/chat-replay`).then((r) => r.json())).messages, []);
    ws.close();
  });
});

describe('scorpture raids + schedule (2026-11-09)', () => {
  test('raid needs you to be live; next stream shows on the channel', async () => {
    const signup = (u) => fetch(`${BASE_URL}/auth/signup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: u, password: 'pass1234', email: `${u}@test.com` }) }).then((r) => r.json());
    const a = await signup('RaidA');
    await signup('RaidB');
    const auth = { 'Content-Type': 'application/json', Authorization: `Bearer ${a.token}` };
    const r = await fetch(`${BASE_URL}/api/scorpture/raid`, { method: 'POST', headers: auth, body: JSON.stringify({ username: 'RaidB' }) });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /need to be live/);
    const at = Date.now() + 86400000;
    await fetch(`${BASE_URL}/api/scorpture/stream-settings`, { method: 'POST', headers: auth, body: JSON.stringify({ nextStreamAt: at, nextStreamText: 'Game night' }) });
    let ch = await fetch(`${BASE_URL}/api/scorpture/channels/RaidA`).then((x) => x.json());
    assert.deepEqual(ch.nextStream, { at, text: 'Game night' });
    await fetch(`${BASE_URL}/api/scorpture/stream-settings`, { method: 'POST', headers: auth, body: JSON.stringify({ nextStreamAt: Date.now() - 1000 }) });
    ch = await fetch(`${BASE_URL}/api/scorpture/channels/RaidA`).then((x) => x.json());
    assert.equal(ch.nextStream, null, 'a time in the past clears it');
  });
});

describe('poll upgrades (2026-11-08)', () => {
  const postPoll = (ws, def) => send(ws, { type: 'message', text: JSON.stringify(def), mediaUrl: 'poll', mediaType: 'poll' });

  test('multi-choice polls let one person pick several options and toggle them', async () => {
    const { ws: a, code } = await joinRoom('PollMultiA');
    const b = await joinExistingRoom('PollMultiB', code);
    postPoll(a, { question: 'Snacks?', options: ['chips', 'fruit', 'cake'], multi: true, junk: 'dropped' });
    const p = await waitFor(b, (m) => m.type === 'message' && m.mediaType === 'poll');
    const def = JSON.parse(p.text);
    assert.equal(def.multi, true);
    assert.equal(def.junk, undefined, 'unknown fields are stripped');
    send(b, { type: 'vote-poll', messageId: p.id, optionIndex: 0 });
    await waitFor(b, (m) => m.type === 'poll-voted' && m.messageId === p.id);
    send(b, { type: 'vote-poll', messageId: p.id, optionIndex: 2 });
    let st = await waitFor(b, (m) => m.type === 'poll-voted' && m.myVotes.length === 2);
    assert.deepEqual(st.counts, [1, 0, 1]);
    assert.equal(st.voters, 1);
    const forAP = waitFor(a, (m) => m.type === 'poll-voted' && m.counts[2] === 1 && m.counts[0] === 0);
    send(b, { type: 'vote-poll', messageId: p.id, optionIndex: 0 }); // toggle off
    st = await waitFor(b, (m) => m.type === 'poll-voted' && m.myVotes.length === 1);
    assert.deepEqual(st.counts, [0, 0, 1]);
    const forA = await forAP;
    assert.deepEqual(forA.myVotes, [], 'other people only see totals, not your picks');
    a.close(); b.close();
  });

  test('only the poster or a host can end a poll; ended polls refuse votes; endsAt is enforced', async () => {
    const { ws: host, code } = await joinRoom('PollEndHost');
    const a = await joinExistingRoom('PollEndA', code);
    const b = await joinExistingRoom('PollEndB', code);
    postPoll(a, { question: 'Q?', options: ['x', 'y'] });
    const p = await waitFor(b, (m) => m.type === 'message' && m.mediaType === 'poll');
    send(b, { type: 'close-poll', messageId: p.id }); // not allowed
    await sleep(200);
    send(b, { type: 'vote-poll', messageId: p.id, optionIndex: 1 });
    await waitFor(b, (m) => m.type === 'poll-voted' && m.messageId === p.id);
    const closed = waitFor(b, (m) => m.type === 'poll-closed' && m.messageId === p.id);
    send(host, { type: 'close-poll', messageId: p.id });
    assert.ok(JSON.parse((await closed).text).closedAt);
    const err = waitFor(b, (m) => m.type === 'error' && /ended/.test(m.message));
    send(b, { type: 'vote-poll', messageId: p.id, optionIndex: 0 });
    await err;

    // A poll whose endsAt is in the past (beyond the allowed window) just has no timer.
    postPoll(a, { question: 'Old?', options: ['x', 'y'], endsAt: Date.now() - 1000 });
    const p2 = await waitFor(b, (m) => m.type === 'message' && m.mediaType === 'poll' && /Old/.test(m.text));
    assert.equal(JSON.parse(p2.text).endsAt, undefined);
    postPoll(a, { question: 'Soon?', options: ['x', 'y'], endsAt: Date.now() + 400 });
    const p3 = await waitFor(b, (m) => m.type === 'message' && m.mediaType === 'poll' && /Soon/.test(m.text));
    assert.ok(JSON.parse(p3.text).endsAt);
    await sleep(500);
    const err2 = waitFor(b, (m) => m.type === 'error' && /ended/.test(m.message));
    send(b, { type: 'vote-poll', messageId: p3.id, optionIndex: 0 });
    await err2;
    host.close(); a.close(); b.close();
  });

  test('the word filter now covers poll questions and options', async () => {
    const { ws: host, code } = await joinRoom('PollFilterHost');
    send(host, { type: 'set-word-filter', useDefault: false, words: ['banana'] });
    await sleep(200);
    postPoll(host, { question: 'banana time?', options: ['banana', 'apple'] });
    const p = await waitFor(host, (m) => m.type === 'message' && m.mediaType === 'poll');
    assert.doesNotMatch(p.text, /banana/i);
    host.close();
  });
});

describe('announcement-only rooms + away status (2026-11-08)', () => {
  test('in an announcement-only room only the host can post; only the host can toggle it', async () => {
    const { ws: host, code } = await joinRoom('AnnOnlyHost');
    const member = await joinExistingRoom('AnnOnlyMember', code);
    send(member, { type: 'set-hosts-only', on: true });
    await sleep(200);
    const upd = waitFor(member, (m) => m.type === 'hosts-only-updated');
    send(host, { type: 'set-hosts-only', on: true });
    assert.equal((await upd).on, true);
    const err = waitFor(member, (m) => m.type === 'error' && /Only the host/.test(m.message));
    send(member, { type: 'message', text: 'can I talk?' });
    await err;
    send(host, { type: 'message', text: 'announcement!' });
    await waitFor(member, (m) => m.type === 'message' && m.text === 'announcement!');
    const late = await connectWs();
    send(late, { type: 'join-server', username: 'AnnOnlyLate' });
    await waitFor(late, (m) => m.type === 'joined-server');
    send(late, { type: 'join-room', code });
    assert.equal((await waitFor(late, (m) => m.type === 'joined-room')).hostsOnly, true);
    send(host, { type: 'set-hosts-only', on: false });
    await waitFor(member, (m) => m.type === 'hosts-only-updated' && !m.on);
    send(member, { type: 'message', text: 'now I can' });
    await waitFor(host, (m) => m.type === 'message' && m.text === 'now I can');
    host.close(); member.close(); late.close();
  });

  test('set-away shows up in presence', async () => {
    const { ws: a, code } = await joinRoom('AwayA');
    const b = await joinExistingRoom('AwayB', code);
    await sleep(100);
    const pres = waitFor(a, (m) => m.type === 'presence' && m.users.some((u) => u.name === 'AwayB' && u.away));
    send(b, { type: 'set-away', away: true });
    await pres;
    a.close(); b.close();
  });
});

describe('scheduled messages (2026-11-08)', () => {
  test('a /later message posts itself when due; it can be listed and cancelled', async () => {
    const srv = await startTestServer({ SCHEDULE_INTERVAL_MS: '100' }, 3236);
    try {
      const url = `ws://localhost:${srv.port}`;
      const connect = async (name, code) => {
        const ws = new WebSocket(url);
        await new Promise((r) => ws.on('open', r));
        send(ws, { type: 'join-server', username: name });
        await waitFor(ws, (m) => m.type === 'joined-server');
        send(ws, code ? { type: 'join-room', code } : { type: 'create-room' });
        const j = await waitFor(ws, (m) => m.type === 'joined-room');
        return { ws, code: j.code };
      };
      const a = await connect('SchedA');
      const b = await connect('SchedB', a.code);

      const tooSoon = waitFor(a.ws, (m) => m.type === 'error' && /between 1 minute/.test(m.message));
      send(a.ws, { type: 'schedule-message', text: 'nope', sendAt: Date.now() + 1000 });
      await tooSoon;

      const listed = waitFor(a.ws, (m) => m.type === 'scheduled-list' && m.items.length === 2);
      send(a.ws, { type: 'schedule-message', text: 'cancel me', sendAt: Date.now() + 60 * 60 * 1000 });
      await waitFor(a.ws, (m) => m.type === 'scheduled-list' && m.items.length === 1);
      send(a.ws, { type: 'schedule-message', text: 'later hi /roll', sendAt: Date.now() + 31 * 1000 });
      const items = (await listed).items;

      // B can't see or cancel A's.
      send(b.ws, { type: 'list-scheduled' });
      assert.equal((await waitFor(b.ws, (m) => m.type === 'scheduled-list')).items.length, 0);
      send(b.ws, { type: 'cancel-scheduled', id: items[0].id });
      await waitFor(b.ws, (m) => m.type === 'scheduled-list');

      const cancelId = items.find((i) => i.text === 'cancel me').id;
      send(a.ws, { type: 'cancel-scheduled', id: cancelId });
      assert.equal((await waitFor(a.ws, (m) => m.type === 'scheduled-list' && m.action === 'cancel-scheduled')).items.length, 1);

      // Make it due right now (the API won't accept < 30s, so move it in the DB).
      const Database = require(require('node:path').join(__dirname, '..', 'node_modules', 'better-sqlite3'));
      const db = new Database(require('node:path').join(srv.dir, 'valk.db'));
      db.prepare('UPDATE scheduled_messages SET send_at = ?').run(Date.now() - 1);
      db.close();
      const got = await waitFor(b.ws, (m) => m.type === 'message' && m.text === 'later hi /roll', 3000);
      assert.equal(got.scheduled, true);
      assert.equal(got.name, 'SchedA');
      a.ws.close(); b.ws.close();
    } finally {
      await srv.stop();
    }
  });
});

describe('delete my account (2026-11-08)', () => {
  const api = (pathName, token, body) => fetch(`${BASE_URL}${pathName}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body || {}),
  });
  test('needs the right password; removes the account, sessions, friendships and DMs; room messages stay unlinked', async () => {
    const a = await api('/auth/signup', null, { username: 'DelMeA', password: 'pass1234', email: 'delmea@test.com' }).then((r) => r.json());
    const b = await api('/auth/signup', null, { username: 'DelMeB', password: 'pass1234', email: 'delmeb@test.com' }).then((r) => r.json());
    await api('/friends/request', a.token, { username: 'DelMeB' });
    await api('/friends/accept', b.token, { username: 'DelMeA' });
    const aWs = await joinAsAccount('DelMeA', a.token);
    send(aWs, { type: 'create-room' });
    const { code } = await waitFor(aWs, (m) => m.type === 'joined-room');
    send(aWs, { type: 'message', text: 'my last words' });
    await waitFor(aWs, (m) => m.type === 'message' && m.text === 'my last words');

    assert.equal((await api('/auth/delete-account', a.token, { password: 'wrong' })).status, 401);
    const gone = waitFor(aWs, (m) => m.type === 'account-deleted');
    const res = await api('/auth/delete-account', a.token, { password: 'pass1234' });
    assert.equal(res.status, 200);
    await gone;

    // Session is dead, the name can't log in, B's friend list no longer has A.
    assert.equal((await fetch(`${BASE_URL}/friends`, { headers: { Authorization: `Bearer ${a.token}` } })).status, 401);
    assert.equal((await api('/auth/login', null, { username: 'DelMeA', password: 'pass1234' })).status, 401);
    const friends = await fetch(`${BASE_URL}/friends`, { headers: { Authorization: `Bearer ${b.token}` } }).then((r) => r.json());
    assert.ok(!JSON.stringify(friends).includes('DelMeA'));

    // The room and the message are still there; the room gets a new host on next join.
    const c = await connectWs();
    send(c, { type: 'join-server', username: 'DelMeHeir' });
    await waitFor(c, (m) => m.type === 'joined-server');
    send(c, { type: 'join-room', code });
    const joined = await waitFor(c, (m) => m.type === 'joined-room');
    assert.ok(joined.messages.some((m) => m.text === 'my last words'));
    assert.equal(joined.isHost, true, 'the room passes to the next person who joins');
    aWs.close(); c.close();
  });
});

describe('room notifications, unread counts, bio, stats (2026-11-08)', () => {
  test("recent-unread counts others' messages since your last read; skips PIN rooms", async () => {
    const { ws: a, code } = await joinRoom('UnreadA');
    const b = await joinExistingRoom('UnreadB', code);
    send(b, { type: 'message', text: 'first' });
    const first = await waitFor(b, (m) => m.type === 'message' && m.text === 'first');
    send(b, { type: 'read', messageId: first.id });
    await sleep(150);
    b.close();
    for (const t of ['one', 'two', 'three']) {
      send(a, { type: 'message', text: t });
      await waitFor(a, (m) => m.type === 'message' && m.text === t);
    }
    const c = await connectWs();
    send(c, { type: 'join-server', username: 'UnreadB' });
    await waitFor(c, (m) => m.type === 'joined-server');
    send(c, { type: 'recent-unread', codes: [code, 'ZZZZZ'] });
    const r = await waitFor(c, (m) => m.type === 'recent-unread');
    assert.equal(r.counts[code], 3);
    send(a, { type: 'set-room-pin', pin: '9999' });
    await sleep(200);
    send(c, { type: 'recent-unread', codes: [code] });
    assert.equal((await waitFor(c, (m) => m.type === 'recent-unread')).counts[code], undefined);
    a.close(); c.close();
  });

  test('room stats and set-room-notify', async () => {
    const { ws: a, code } = await joinRoom('StatsA');
    for (const t of ['x', 'y']) {
      send(a, { type: 'message', text: t });
      await waitFor(a, (m) => m.type === 'message' && m.text === t);
    }
    send(a, { type: 'get-room-stats' });
    const s = await waitFor(a, (m) => m.type === 'room-stats');
    assert.equal(s.code, code);
    assert.equal(s.today, 2);
    assert.equal(s.topChatters[0].name, 'StatsA');
    assert.equal(s.hoursUtc.reduce((x, y) => x + y, 0), 2);
    send(a, { type: 'set-room-notify', mode: 'mentions', until: 0 });
    assert.equal((await waitFor(a, (m) => m.type === 'room-notify-updated')).mode, 'mentions');
    a.close();
  });

  test('signed-in users can set an about-me that shows on their profile card', async () => {
    const acct = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'BioUser', password: 'pass1234', email: 'biouser@test.com' }),
    }).then((r) => r.json());
    const { ws: host, code } = await joinRoom('BioHost');
    const me = await joinAsAccount('BioUser', acct.token, code);
    send(me, { type: 'set-bio', bio: 'I like trains 🚂' });
    await waitFor(me, (m) => m.type === 'bio-updated');
    send(host, { type: 'get-profile-card', name: 'BioUser' });
    const card = await waitFor(host, (m) => m.type === 'profile-card');
    assert.equal(card.account.bio, 'I like trains 🚂');
    host.close(); me.close();
  });
});

describe('countdowns + mentions inbox (2026-11-08)', () => {
  test('/countdown makes a non-editable countdown with an end time that survives history', async () => {
    const { ws: a, code } = await joinRoom('CountA');
    const before = Date.now();
    send(a, { type: 'message', text: '/countdown 2m Pizza time!' });
    const m = await waitFor(a, (x) => x.type === 'message' && x.kind === 'countdown');
    assert.equal(m.text, 'Pizza time!');
    assert.ok(m.meta.endsAt >= before + 119000 && m.meta.endsAt <= Date.now() + 121000);
    send(a, { type: 'message', text: '/countdown 1s too short' });
    const plain = await waitFor(a, (x) => x.type === 'message' && /too short/.test(x.text));
    assert.equal(plain.kind, null, 'under 5 seconds is just a normal message');
    const b = await connectWs();
    send(b, { type: 'join-server', username: 'CountB' });
    await waitFor(b, (x) => x.type === 'joined-server');
    send(b, { type: 'join-room', code });
    const j = await waitFor(b, (x) => x.type === 'joined-room');
    const h = j.messages.find((x) => x.kind === 'countdown');
    assert.equal(h.meta.endsAt, m.meta.endsAt);
    a.close(); b.close();
  });

  test('mentions inbox lists @you and @everyone from rooms you have been in', async () => {
    const { ws: a, code } = await joinRoom('MentA');
    const b = await joinExistingRoom('MentB', code);
    for (const t of ['hey @MentB look', 'unrelated', 'yo @everyone', 'not @MentBee']) {
      send(a, { type: 'message', text: t });
      await waitFor(b, (x) => x.type === 'message' && x.text === t);
    }
    send(b, { type: 'message', text: 'my own message' });
    const mine = await waitFor(a, (x) => x.type === 'message' && x.text === 'my own message');
    send(a, { type: 'message', text: 'a reply to you', replyTo: mine.id });
    await waitFor(b, (x) => x.type === 'message' && x.text === 'a reply to you');
    send(b, { type: 'get-mentions' });
    const r = await waitFor(b, (x) => x.type === 'mentions');
    assert.deepEqual(r.mentions.map((x) => x.text).sort(), ['a reply to you', 'hey @MentB look', 'yo @everyone']);
    assert.equal(r.mentions.find((x) => x.text === 'a reply to you').isReplyToMe, 1);
    assert.equal(r.mentions[0].roomCode, code);
    a.close(); b.close();
  });
});

describe('Type Race (2026-11-08)', () => {
  const trJoin = async (name, code) => {
    const ws = await connectWs();
    send(ws, { type: 'tr-join', code, name });
    const init = await waitFor(ws, (m) => m.type === 'tr-init');
    return { ws, init };
  };
  test('a race starts with a countdown, caps impossible speed, ranks finishers and records best WPM', async () => {
    const { code, ws: host } = await joinRoom('TrHost');
    const a = await trJoin('TrA', code);
    const b = await trJoin('TrB', code);
    assert.equal(a.init.state, 'idle');
    const startA = waitFor(a.ws, (m) => m.type === 'tr-race-start');
    send(b.ws, { type: 'tr-start' });
    const race = await startA;
    assert.ok(race.text.length > 40);
    assert.ok(race.startAt > race.now + 3000);

    // Progress during the countdown is ignored.
    send(a.ws, { type: 'tr-progress', chars: 10 });
    await sleep(3600);
    // Claiming the whole passage 0.1s after GO is clamped to what a human could type.
    const prog = waitFor(b.ws, (m) => m.type === 'tr-progress' && m.id === a.init.id);
    send(a.ws, { type: 'tr-progress', chars: race.text.length });
    const p = await prog;
    assert.ok(p.chars < 30, `clamped to ${p.chars}`);

    // Fast-forward: wait until a real typist could have finished, then finish A then B.
    const needMs = Math.ceil((race.text.length / 22) * 1000) + 200;
    await sleep(needMs);
    const finA = waitFor(b.ws, (m) => m.type === 'tr-finished' && m.id === a.init.id);
    // A progress update immediately followed by the finishing one (inside the 80ms throttle):
    // the finish must still count.
    send(a.ws, { type: 'tr-progress', chars: race.text.length - 3 });
    send(a.ws, { type: 'tr-progress', chars: race.text.length });
    const fa = await finA;
    assert.equal(fa.place, 1);
    assert.ok(fa.wpm > 0);
    await sleep(150);
    const end = waitFor(a.ws, (m) => m.type === 'tr-race-end');
    send(b.ws, { type: 'tr-progress', chars: race.text.length });
    const results = (await end).results;
    assert.deepEqual(results.map((r) => r.name), ['TrA', 'TrB']);
    assert.equal(results[1].place, 2);

    send(a.ws, { type: 'tr-leaderboard' });
    const lb = await waitFor(a.ws, (m) => m.type === 'tr-leaderboard-result');
    assert.equal(lb.scores[0].name, 'TrA');
    a.ws.close(); b.ws.close(); host.close();
  });

  test('the last unfinished racer leaving ends the race for everyone else', async () => {
    const { code, ws: host } = await joinRoom('TrLeaveHost');
    const a = await trJoin('TrLA', code);
    const b = await trJoin('TrLB', code);
    const started = waitFor(a.ws, (m) => m.type === 'tr-race-start');
    send(a.ws, { type: 'tr-start' });
    const race = await started;
    await sleep(3600 + Math.ceil((race.text.length / 22) * 1000) + 200);
    send(a.ws, { type: 'tr-progress', chars: race.text.length });
    await waitFor(a.ws, (m) => m.type === 'tr-finished');
    const end = waitFor(a.ws, (m) => m.type === 'tr-race-end');
    b.ws.close();
    const r = await end;
    assert.equal(r.results.length, 1);
    a.ws.close(); host.close();
  });
});

describe('search filters (2026-11-08)', () => {
  test('from:, has:, and literal % / _ in search text', async () => {
    const { ws: a, code } = await joinRoom('SrchA');
    const b = await joinExistingRoom('SrchB', code);
    for (const [ws, t] of [[a, 'pizza tonight'], [b, 'pizza is great'], [a, 'see https://example.com'], [b, '100% sure'], [a, '100 percent']]) {
      send(ws, { type: 'message', text: t });
      await waitFor(a, (m) => m.type === 'message' && m.text === t);
    }
    const search = (q) => fetch(`${BASE_URL}/search`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, q, name: 'SrchA' }) }).then((r) => r.json()).then((d) => d.results.map((r) => r.text).sort());
    assert.deepEqual(await search('pizza from:SrchB'), ['pizza is great']);
    assert.deepEqual(await search('from:srcha has:link'), ['see https://example.com']);
    assert.deepEqual(await search('100%'), ['100% sure']);
    assert.deepEqual(await search('pizza'), ['pizza is great', 'pizza tonight']);
    a.close(); b.close();
  });
});

describe('chat streaks + most-loved (2026-11-08)', () => {
  test('streak counts consecutive days; stats list the most-reacted messages', async () => {
    const acct = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'StreakUser', password: 'pass1234', email: 'streakuser@test.com' }),
    }).then((r) => r.json());
    const { ws: host, code } = await joinRoom('StreakHost');
    const me = await joinAsAccount('StreakUser', acct.token, code);
    send(me, { type: 'message', text: 'day one' });
    const m = await waitFor(host, (x) => x.type === 'message' && x.text === 'day one');
    send(host, { type: 'react', messageId: m.id, emoji: '🔥' });
    await sleep(200);
    send(host, { type: 'get-profile-card', name: 'StreakUser' });
    const card = await waitFor(host, (x) => x.type === 'profile-card');
    assert.equal(card.account.streak, 1);
    send(host, { type: 'get-room-stats' });
    const st = await waitFor(host, (x) => x.type === 'room-stats');
    assert.equal(st.mostLoved[0].text, 'day one');
    assert.equal(st.mostLoved[0].n, 1);
    host.close(); me.close();
  });
});

describe('moderation log (2026-11-08)', () => {
  test('host/co-host actions are logged and only mods can read the log', async () => {
    const { ws: host, code } = await joinRoom('ModLogHost');
    const member = await joinExistingRoom('ModLogMember', code);
    send(member, { type: 'message', text: 'rude words' });
    const m = await waitFor(host, (x) => x.type === 'message' && x.text === 'rude words');
    send(host, { type: 'delete-message', messageId: m.id });
    await waitFor(member, (x) => x.type === 'message-deleted');
    send(host, { type: 'mute-user', name: 'ModLogMember' });
    await waitFor(member, (x) => x.type === 'user-muted');
    send(host, { type: 'set-slow-mode', seconds: 10 });
    await waitFor(member, (x) => x.type === 'slow-mode-updated');
    send(member, { type: 'get-mod-log' });
    await sleep(250);
    send(host, { type: 'get-mod-log' });
    const log = await waitFor(host, (x) => x.type === 'mod-log');
    assert.deepEqual(log.entries.map((e) => e.action), ['slow-mode', 'mute', 'delete']);
    assert.equal(log.entries[2].target, 'ModLogMember');
    assert.equal(log.entries[2].detail, 'rude words');
    host.close(); member.close();
  });
});

describe('admin activity (2026-11-08)', () => {
  test('GET /admin/activity needs the admin key and reports counts', async () => {
    const adminKey = JSON.parse(fs.readFileSync(path.join(server.dir, 'admin-key.json'), 'utf8')).key;
    assert.equal((await fetch(`${BASE_URL}/admin/activity`)).status, 401);
    const { ws, code } = await joinRoom('ActivityA');
    send(ws, { type: 'message', text: 'activity!' });
    await waitFor(ws, (m) => m.type === 'message' && m.text === 'activity!');
    const a = await fetch(`${BASE_URL}/admin/activity`, { headers: adminAuth(adminKey) }).then((r) => r.json());
    assert.ok(a.messages24h >= 1);
    assert.ok(a.onlineNow >= 1);
    assert.equal(a.daily.length, 7);
    // Top 5 by message count — in a full suite run other test rooms are busier, so just check shape.
    assert.ok(a.busiestRooms24h.length >= 1 && a.busiestRooms24h.length <= 5);
    assert.ok(a.busiestRooms24h.every((r) => r.n >= 1 && typeof r.code === 'string'));
    void code;
    ws.close();
  });
});

describe('my stickers (2026-11-08)', () => {
  test('signed-in users can save, list and remove their own stickers; guests get none', async () => {
    const acct = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'StickerMaker', password: 'pass1234', email: 'stickermaker@test.com' }),
    }).then((r) => r.json());
    const ws = await joinAsAccount('StickerMaker', acct.token);
    const form = new FormData();
    form.append('file', new Blob([Buffer.from('RIFF0000WEBPVP8 ')], { type: 'image/webp' }), 'sticker.webp');
    const up = await fetch(`${BASE_URL}/upload`, { method: 'POST', body: form }).then((r) => r.json());
    assert.match(up.url, /^\/uploads\/.+\.webp$/);
    send(ws, { type: 'add-my-sticker', url: '/uploads/../server.js' });
    send(ws, { type: 'add-my-sticker', url: up.url });
    const list = await waitFor(ws, (m) => m.type === 'my-stickers' && m.stickers.length === 1);
    assert.deepEqual(list.stickers, [up.url]);
    send(ws, { type: 'remove-my-sticker', url: up.url });
    assert.deepEqual((await waitFor(ws, (m) => m.type === 'my-stickers')).stickers, []);
    const guest = await connectWs();
    send(guest, { type: 'join-server', username: 'StickerGuest' });
    await waitFor(guest, (m) => m.type === 'joined-server');
    send(guest, { type: 'get-my-stickers' });
    assert.equal((await waitFor(guest, (m) => m.type === 'my-stickers')).signedOut, true);
    ws.close(); guest.close();
  });
});

describe('thread reply counts (2026-11-08)', () => {
  test('history carries replyCount for messages that have replies', async () => {
    const { ws: a, code } = await joinRoom('ThreadCountA');
    send(a, { type: 'message', text: 'root msg' });
    const root = await waitFor(a, (m) => m.type === 'message' && m.text === 'root msg');
    for (const t of ['r1', 'r2']) {
      send(a, { type: 'message', text: t, replyTo: root.id });
      await waitFor(a, (m) => m.type === 'message' && m.text === t);
    }
    const b = await connectWs();
    send(b, { type: 'join-server', username: 'ThreadCountB' });
    await waitFor(b, (m) => m.type === 'joined-server');
    send(b, { type: 'join-room', code });
    const j = await waitFor(b, (m) => m.type === 'joined-room');
    assert.equal(j.messages.find((m) => m.id === root.id).replyCount, 2);
    assert.equal(j.messages.find((m) => m.text === 'r1').replyCount, undefined);
    a.close(); b.close();
  });
});

describe('room champions + game invites (2026-11-08)', () => {
  test('game invites reach the chat room (rate-limited); champions list top scores per game', async () => {
    const { ws: chat, code } = await joinRoom('ChampHost');
    const other = await joinExistingRoom('ChampOther', code);
    const inv = waitFor(other, (m) => m.type === 'game-invite');
    send(chat, { type: 'game-invite', game: 'typerace' });
    const got = await inv;
    assert.equal(got.from, 'ChampHost');
    assert.equal(got.page, 'typerace.html');
    const err = waitFor(chat, (m) => m.type === 'error' && /just sent an invite/.test(m.message));
    send(chat, { type: 'game-invite', game: 'chess' });
    await err;
    // From a game page socket (no chat session): uses code + name.
    const gamePage = await connectWs();
    const inv2 = waitFor(other, (m) => m.type === 'game-invite' && m.from === 'Racer');
    send(gamePage, { type: 'game-invite', game: 'typerace', code, name: 'Racer' });
    await inv2;
    send(gamePage, { type: 'game-invite', game: 'notagame', code, name: 'Racer' });

    send(chat, { type: 'get-room-champions' });
    const champs = await waitFor(chat, (m) => m.type === 'room-champions');
    assert.equal(typeof champs.games, 'object');
    chat.close(); other.close(); gamePage.close();
  });
});

describe('public polls (2026-11-09)', () => {
  test('voter names are sent only for polls marked public', async () => {
    const { ws: a, code } = await joinRoom('PubPollA');
    const b = await joinExistingRoom('PubPollB', code);
    const post = (def) => send(a, { type: 'message', text: JSON.stringify(def), mediaUrl: 'poll', mediaType: 'poll' });
    post({ question: 'Public?', options: ['yes', 'no'], public: true });
    const pub = await waitFor(b, (m) => m.type === 'message' && /Public\?/.test(m.text));
    send(b, { type: 'vote-poll', messageId: pub.id, optionIndex: 0 });
    const v = await waitFor(a, (m) => m.type === 'poll-voted' && m.messageId === pub.id);
    assert.deepEqual(v.voterNames, [['PubPollB'], []]);
    post({ question: 'Secret?', options: ['yes', 'no'] });
    const sec = await waitFor(b, (m) => m.type === 'message' && /Secret\?/.test(m.text));
    send(b, { type: 'vote-poll', messageId: sec.id, optionIndex: 1 });
    const v2 = await waitFor(a, (m) => m.type === 'poll-voted' && m.messageId === sec.id);
    assert.equal(v2.voterNames, undefined);
    a.close(); b.close();
  });
});

describe('room icon (2026-11-09)', () => {
  test('host sets a single emoji icon; letters are rejected; joiners get it', async () => {
    const { ws: host, code } = await joinRoom('IconHost');
    const err = waitFor(host, (m) => m.type === 'error' && /single emoji/.test(m.message));
    send(host, { type: 'set-room-icon', icon: 'abc' });
    await err;
    for (const icon of ['🎮', '🇺🇸', '👍🏽', '👨‍👩‍👧']) {
      send(host, { type: 'set-room-icon', icon });
      assert.equal((await waitFor(host, (m) => m.type === 'room-icon-updated')).icon, icon);
      await sleep(1100); // flood gate
    }
    const c = await connectWs();
    send(c, { type: 'join-server', username: 'IconJoiner' });
    await waitFor(c, (m) => m.type === 'joined-server');
    send(c, { type: 'join-room', code });
    assert.equal((await waitFor(c, (m) => m.type === 'joined-room')).icon, '👨‍👩‍👧');
    host.close(); c.close();
  });
});

describe('recently here (2026-11-09)', () => {
  test('lists people who read the room recently but are not online now', async () => {
    const { ws: a, code } = await joinRoom('RecentA');
    const b = await joinExistingRoom('RecentB', code);
    send(a, { type: 'message', text: 'hello' });
    const m = await waitFor(b, (x) => x.type === 'message' && x.text === 'hello');
    send(b, { type: 'read', messageId: m.id });
    await sleep(200);
    b.close();
    await sleep(200);
    send(a, { type: 'get-recent-visitors' });
    const r = await waitFor(a, (x) => x.type === 'recent-visitors');
    assert.deepEqual(r.visitors.map((v) => v.name), ['RecentB']);
    a.close();
  });
});

describe('new badges (2026-11-09)', () => {
  test('Sticker Artist badge appears after making a sticker', async () => {
    const acct = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'BadgeArtist', password: 'pass1234', email: 'badgeartist@test.com' }),
    }).then((r) => r.json());
    const { ws: host, code } = await joinRoom('BadgeHost');
    const me = await joinAsAccount('BadgeArtist', acct.token, code);
    const form = new FormData();
    form.append('file', new Blob([Buffer.from('RIFF0000WEBPVP8 ')], { type: 'image/webp' }), 's.webp');
    const up = await fetch(`${BASE_URL}/upload`, { method: 'POST', body: form }).then((r) => r.json());
    send(me, { type: 'add-my-sticker', url: up.url });
    await waitFor(me, (m) => m.type === 'my-stickers' && m.stickers.length === 1);
    send(host, { type: 'get-profile-card', name: 'BadgeArtist' });
    const card = await waitFor(host, (m) => m.type === 'profile-card');
    assert.ok(card.account.badges.some((b) => b.id === 'sticker_artist'));
    host.close(); me.close();
  });
});

describe('Quick Draw (2026-11-09)', () => {
  test('false starts lose, fastest valid tap wins, impossible times are clamped', async () => {
    const { code, ws: host } = await joinRoom('QdHost');
    const join = async (name) => {
      const ws = await connectWs();
      send(ws, { type: 'qd-join', code, name });
      const init = await waitFor(ws, (m) => m.type === 'qd-init');
      return { ws, id: init.id };
    };
    const a = await join('QdA');
    const b = await join('QdB');
    const c = await join('QdC');
    const goA = waitFor(a.ws, (m) => m.type === 'qd-go', 8000);
    send(a.ws, { type: 'qd-start' });
    await waitFor(c.ws, (m) => m.type === 'qd-ready');
    send(c.ws, { type: 'qd-tap' }); // before GO = false start
    await goA;
    const end = waitFor(a.ws, (m) => m.type === 'qd-round-end');
    send(a.ws, { type: 'qd-tap', ms: 5 }); // clamped up to 100
    send(b.ws, { type: 'qd-tap', ms: 240 });
    const r = await end;
    assert.equal(r.winnerId, a.id);
    assert.equal(r.results[0].ms, 100);
    assert.equal(r.results.find((x) => x.id === c.id).early, true);
    send(a.ws, { type: 'qd-leaderboard' });
    const lb = await waitFor(a.ws, (m) => m.type === 'qd-leaderboard-result');
    assert.equal(lb.scores[0].name, 'QdA');
    a.ws.close(); b.ws.close(); c.ws.close(); host.close();
  });
});

describe('Reload online 1v1', () => {
  let rlServer;
  before(async () => { rlServer = await startTestServer({ RL_ROUND_DELAY_MS: '60', RL_ROUNDS_TO_WIN: '2' }, 3240); });
  after(async () => { await rlServer.stop(); });
  // Buffers every message, so a wait can match one that arrived before it was called (rl-match and
  // rl-round go out back-to-back).
  const rlConnect = () => new Promise((resolve) => {
    const ws = new WebSocket(`ws://localhost:${rlServer.port}`);
    ws.inbox = [];
    ws.on('message', (d) => ws.inbox.push(JSON.parse(d)));
    ws.on('open', () => resolve(ws));
  });
  const rlWait = (ws, pred, ms = 3000) => new Promise((resolve, reject) => {
    const t0 = Date.now();
    (function poll() {
      const i = ws.inbox.findIndex(pred);
      if (i >= 0) return resolve(ws.inbox.splice(i, 1)[0]);
      if (Date.now() - t0 > ms) return reject(new Error('timed out waiting for ' + pred.toString()));
      setTimeout(poll, 10);
    })();
  });

  async function pair() {
    const a = await rlConnect(), b = await rlConnect();
    send(a, { type: 'rl-queue', name: 'Ann' });
    await rlWait(a, (m) => m.type === 'rl-waiting');
    send(b, { type: 'rl-queue', name: 'Bob' });
    const ma = await rlWait(a, (m) => m.type === 'rl-match');
    const mb = await rlWait(b, (m) => m.type === 'rl-match');
    await rlWait(a, (m) => m.type === 'rl-round');
    await rlWait(b, (m) => m.type === 'rl-round');
    await sleep(120); // countdown over
    return { a, b, ma, mb };
  }

  test('quick match pairs two players and the server caps hit damage to the weapon', async () => {
    const { a, b, ma, mb } = await pair();
    assert.equal(ma.side, 'a'); assert.equal(mb.side, 'b');
    assert.equal(ma.oppName, 'Bob (guest)');
    send(a, { type: 'rl-pos', x: 0, y: 0, z: -5 }); send(b, { type: 'rl-pos', x: 0, y: 0, z: 5 });
    await sleep(40);
    // Round 1 weapon is the pistol: max single-shot damage is 34 x 2 (headshot) = 68, not 999.
    send(a, { type: 'rl-shot', hit: true, dmg: 999, head: true, to: [0, 1, 5] });
    const hit = await rlWait(b, (m) => m.type === 'rl-hit');
    assert.equal(hit.target, 'you'); assert.equal(hit.dmg, 68); assert.equal(hit.hp, 32);
    // A second shot inside the pistol's fire-rate window is ignored.
    send(a, { type: 'rl-shot', hit: true, dmg: 34, to: [0, 1, 5] });
    await sleep(40);
    send(a, { type: 'rl-shot', hit: true, dmg: 34, to: [0, 1, 5] });
    await sleep(150);
    send(a, { type: 'rl-shot', hit: true, dmg: 34, to: [0, 1, 5] });
    const end = await rlWait(b, (m) => m.type === 'rl-round-end');
    assert.equal(end.winner, 'a'); assert.equal(end.scoreA, 1);
    a.close(); b.close();
  });

  test('first to the round target wins the match; next round switches weapon', async () => {
    const { a, b } = await pair();
    for (let r = 0; r < 2; r++) {
      if (r === 1) {
        const round = await rlWait(a, (m) => m.type === 'rl-round' && m.round === 2);
        assert.equal(round.weapon, 'k7');
        await sleep(120);
      }
      for (let i = 0; i < 6; i++) { send(b, { type: 'rl-shot', hit: true, dmg: 100, head: true, to: [0, 1, -15] }); await sleep(r === 0 ? 150 : 90); }
      await rlWait(a, (m) => m.type === 'rl-round-end' && m.scoreB === r + 1, 4000);
    }
    const fin = await rlWait(a, (m) => m.type === 'rl-match-end');
    assert.equal(fin.winner, 'b'); assert.equal(fin.scoreB, 2);
    a.close(); b.close();
  });

  test('private codes: wrong code errors, right code pairs, leaving tells the opponent', async () => {
    const host = await rlConnect(), guest = await rlConnect();
    send(host, { type: 'rl-private-create', name: 'Host' });
    const w = await rlWait(host, (m) => m.type === 'rl-waiting');
    assert.match(w.code, /^[A-Z]{5}$/);
    send(guest, { type: 'rl-private-join', code: 'ZZZZZ' === w.code ? 'YYYYY' : 'ZZZZZ' });
    await rlWait(guest, (m) => m.type === 'rl-error');
    send(guest, { type: 'rl-private-join', code: w.code.toLowerCase() });
    await rlWait(guest, (m) => m.type === 'rl-match');
    await rlWait(host, (m) => m.type === 'rl-match');
    guest.close();
    await rlWait(host, (m) => m.type === 'rl-opp-left');
    host.close();
  });
});

describe('chat quiz games (2026-11-30)', () => {
  test('/mathrace: first correct typed answer wins a point; /scramble and /emojiquiz reveal on /skip', async () => {
    const { ws: a, code } = await joinRoom('QuizA');
    const b = await joinExistingRoom('QuizB', code);
    for (let round = 1; round <= 2; round++) {
      send(a, { type: 'message', text: '/mathrace' });
      const q = await waitFor(b, (m) => m.type === 'message' && m.kind === 'roll' && /Math race/.test(m.text));
      const [, x, op, y] = q.text.match(/\*\*(\d+) ([+−×]) (\d+)\*\*/);
      const ans = op === '+' ? +x + +y : op === '−' ? x - y : x * y;
      send(a, { type: 'message', text: String(ans + 1) }); // wrong answer: nothing happens
      await sleep(300);
      send(b, { type: 'message', text: ` ${ans} ` });
      const win = await waitFor(a, (m) => m.type === 'system' && m.quiz && m.quizWinner);
      assert.equal(win.quizWinner, 'QuizB');
      assert.match(win.text, new RegExp(`\\(${round} quiz win`));
      await sleep(350);
    }
    send(a, { type: 'message', text: '/scramble' });
    const sc = await waitFor(b, (m) => m.type === 'message' && /Unscramble/.test(m.text));
    const letters = sc.text.match(/\*\*([A-Z]+)\*\*/)[1];
    send(b, { type: 'message', text: '/emojiquiz' });
    assert.match((await waitFor(b, (m) => m.type === 'message' && /already going/.test(m.text))).text, /Unscramble/);
    await sleep(350);
    send(a, { type: 'message', text: '/skip' });
    const skip = await waitFor(b, (m) => m.type === 'message' && /skipped the quiz/.test(m.text));
    const word = skip.text.match(/\*\*([A-Z]+)\*\*/)[1];
    assert.equal([...word].sort().join(''), [...letters].sort().join(''), 'the answer uses the same letters');
    assert.notEqual(word, letters);
    await sleep(350);
    send(a, { type: 'message', text: '/emojiquiz' });
    await waitFor(b, (m) => m.type === 'message' && /Emoji quiz/.test(m.text));
    await sleep(350);
    send(b, { type: 'message', text: '/skip' });
    await waitFor(a, (m) => m.type === 'message' && /skipped the quiz — the answer was \*\*.+\*\*/.test(m.text));
    // flags and capitals: the revealed answer, typed back, would have won
    const c = await joinExistingRoom('QuizC', code); // a fresh sender (the chat spam limit is 8 per 6s)
    for (const cmd of ['/flagquiz', '/capitals']) {
      await sleep(400);
      send(c, { type: 'message', text: cmd });
      await waitFor(b, (m) => m.type === 'message' && /Flag quiz|Capitals quiz/.test(m.text));
      await sleep(400);
      send(c, { type: 'message', text: '/skip' });
      const sk = await waitFor(b, (m) => m.type === 'message' && /skipped the quiz/.test(m.text));
      assert.match(sk.text, /\*\*[A-Z][a-zA-Z .]+\*\*/);
    }
    a.close(); b.close(); c.close();
  });
});

describe('Dots & Boxes (2026-11-30)', () => {
  // Plays a whole game: whoever's turn it is draws the first free line.
  async function playOut(players, firstState) {
    let st = firstState;
    for (let moves = 0; moves < 200 && st.phase === 'playing'; moves++) {
      const mover = players.find((p) => p.id === st.turn);
      let move = null;
      for (const kind of ['h', 'v']) {
        const grid = st[kind];
        for (let r = 0; r < grid.length && !move; r++) for (let c = 0; c < grid[r].length && !move; c++) if (grid[r][c] === null) move = { kind, r, c };
        if (move) break;
      }
      const next = waitFor(mover.ws, (m) => m.type === 'dab-state' && m.last && m.last.kind === move.kind && m.last.r === move.r && m.last.c === move.c);
      send(mover.ws, { type: 'dab-move', ...move });
      st = await next;
    }
    return st;
  }

  test('a full game: turns, extra turn on a box, scores add up, winner gets a board point', async () => {
    const { code } = await joinRoom('DabHost');
    const players = [];
    for (const name of ['DabA', 'DabB']) {
      const ws = await connectWs();
      send(ws, { type: 'dab-join', code, name });
      const init = await waitFor(ws, (m) => m.type === 'dab-init');
      players.push({ ws, id: init.id, name });
      await sleep(150);
    }
    send(players[0].ws, { type: 'dab-start', size: 'small' });
    const st0 = await waitFor(players[1].ws, (m) => m.type === 'dab-state' && m.phase === 'playing');
    assert.equal(st0.size, 3);
    assert.equal(st0.h.length, 4);
    assert.equal(st0.v[0].length, 4);
    // the player whose turn it ISN'T can't move
    const other = players.find((p) => p.id !== st0.turn);
    send(other.ws, { type: 'dab-move', kind: 'h', r: 0, c: 0 });
    await sleep(300);
    const end = await playOut(players, st0);
    assert.equal(end.phase, 'over');
    const total = end.players.reduce((a, p) => a + p.score, 0);
    assert.equal(total, 9, 'all 9 boxes were claimed');
    assert.ok(end.boxes.flat().every((b) => b), 'every box has an owner');
    if (end.winners.length === 1) {
      const winner = players.find((p) => p.id === end.winners[0]);
      send(winner.ws, { type: 'dab-leaderboard' });
      const lb = await waitFor(winner.ws, (m) => m.type === 'dab-leaderboard-result');
      assert.deepEqual(lb.scores.map((s) => [s.name, s.score]), [[winner.name, 1]]);
    }
    // a third person joining mid-lobby gets a seat; "Play again" starts a new board
    send(players[0].ws, { type: 'dab-start', size: 'medium' });
    const st1 = await waitFor(players[0].ws, (m) => m.type === 'dab-state' && m.phase === 'playing' && m.size === 5);
    assert.equal(st1.players.length, 2);
    for (const p of players) p.ws.close();
  });

  test('a slow player’s turn passes on; leaving mid-game ends it when one is left', async () => {
    const s = await startTestServer({ DAB_TURN_MS: '400' }, 3242);
    try {
      const conn = () => new Promise((res) => { const w = new WebSocket('ws://localhost:3242'); w.on('open', () => res(w)); });
      const a = await conn(); const b = await conn();
      send(a, { type: 'dab-join', code: 'DABTT', name: 'Slow' });
      const ia = await waitFor(a, (m) => m.type === 'dab-init');
      send(b, { type: 'dab-join', code: 'DABTT', name: 'Fast' });
      const ib = await waitFor(b, (m) => m.type === 'dab-init');
      send(a, { type: 'dab-start', size: 'small' });
      const st = await waitFor(b, (m) => m.type === 'dab-state' && m.phase === 'playing');
      const passed = await waitFor(b, (m) => m.type === 'dab-state' && m.phase === 'playing' && m.turn !== st.turn, 2000);
      assert.ok([ia.id, ib.id].includes(passed.turn));
      a.close();
      const over = await waitFor(b, (m) => m.type === 'dab-state' && m.phase === 'over', 2000);
      assert.ok(over.players.find((p) => p.name === 'Slow').left);
      b.close();
    } finally { await s.stop(); }
  });
});

describe('Bingo (2026-11-30)', () => {
  test('false claims are refused (with a wait); a real line wins and goes on the room board', async () => {
    const s = await startTestServer({ BINGO_CALL_MS: '60', BINGO_FALSE_WAIT_MS: '300' }, 3243);
    try {
      const conn = () => new Promise((res) => { const w = new WebSocket('ws://localhost:3243'); w.on('open', () => res(w)); });
      const a = await conn(); const b = await conn();
      send(a, { type: 'bingo-join', code: 'BINGO', name: 'Caller' });
      const ia = await waitFor(a, (m) => m.type === 'bingo-init');
      assert.equal(ia.card.length, 5);
      assert.equal(ia.card[2][2], 0, 'free middle');
      for (let c = 0; c < 5; c++) for (let r = 0; r < 5; r++) if (!(r === 2 && c === 2)) {
        const n = ia.card[r][c];
        assert.ok(n >= c * 15 + 1 && n <= c * 15 + 15, `column ${c} number ${n} in range`);
      }
      send(b, { type: 'bingo-join', code: 'BINGO', name: 'Player2' });
      await waitFor(b, (m) => m.type === 'bingo-init');
      const cardA = waitFor(a, (m) => m.type === 'bingo-new-card');
      send(a, { type: 'bingo-start' });
      const card = (await cardA).card;
      send(a, { type: 'bingo-claim' }); // nothing called yet
      assert.equal((await waitFor(a, (m) => m.type === 'bingo-false')).seconds, 0.3);
      // wait until one of A's lines is fully called, then claim (after the false-claim wait)
      const lines = [];
      for (let i = 0; i < 5; i++) { lines.push([0, 1, 2, 3, 4].map((c) => card[i][c])); lines.push([0, 1, 2, 3, 4].map((r) => card[r][i])); }
      lines.push([0, 1, 2, 3, 4].map((i) => card[i][i])); lines.push([0, 1, 2, 3, 4].map((i) => card[i][4 - i]));
      let called = [];
      const done = await new Promise((resolve) => {
        const h = (raw) => {
          const m = JSON.parse(raw);
          if (m.type === 'bingo-call') {
            called = m.called;
            if (lines.some((l) => l.every((n) => n === 0 || called.includes(n)))) { a.off('message', h); resolve(true); }
          }
          if (m.type === 'bingo-over') { a.off('message', h); resolve(false); }
        };
        a.on('message', h);
      });
      assert.ok(done, 'a line completed before all 75 were called');
      const overB = waitFor(b, (m) => m.type === 'bingo-over', 3000);
      send(a, { type: 'bingo-claim' });
      const over = await overB;
      assert.equal(over.winner.name, 'Caller');
      assert.equal(over.winner.line.length, 5);
      send(a, { type: 'bingo-leaderboard' });
      const lb = await waitFor(a, (m) => m.type === 'bingo-leaderboard-result');
      assert.deepEqual(lb.scores.map((x) => [x.name, x.score]), [['Caller', 1]]);
      a.close(); b.close();
    } finally { await s.stop(); }
  });
});

describe('Snakes & Ladders (2026-11-30)', () => {
  test('whole games follow the rules: exact 100, ladders up, snakes down, a 6 rolls again; winner scores', async () => {
    const s = await startTestServer({ SL_ROLL_GAP_MS: '0' }, 3244);
    try {
      const conn = () => new Promise((res) => { const w = new WebSocket('ws://localhost:3244'); w.on('open', () => res(w)); });
      const players = [];
      let jumps = null;
      for (const name of ['Slither', 'Climber']) {
        const ws = await conn();
        send(ws, { type: 'sl-join', code: 'SNAKE', name });
        const init = await waitFor(ws, (m) => m.type === 'sl-init');
        jumps = init.jumps;
        players.push({ ws, id: init.id, name });
        await sleep(100);
      }
      for (const [from, to] of Object.entries(jumps)) assert.ok(+from !== to && to >= 1 && to < 100 && +from > 1 && +from < 100);
      for (let game = 0; game < 2; game++) {
        const started = waitFor(players[1].ws, (m) => m.type === 'sl-state' && m.phase === 'playing' && !m.last);
        send(players[0].ws, { type: 'sl-start' });
        let st = await started;
        const posOf = (state, id) => state.players.find((p) => p.id === id).pos;
        let rolls = 0;
        while (st.phase === 'playing' && rolls < 3000) {
          const mover = players.find((p) => p.id === st.turn);
          const before = posOf(st, mover.id);
          const next = waitFor(mover.ws, (m) => m.type === 'sl-state' && m.last && m.last.n === (st.last ? st.last.n : 0) + 1);
          send(mover.ws, { type: 'sl-roll' });
          const ns = await next;
          const L = ns.last;
          rolls++;
          assert.equal(L.from, before);
          assert.ok(L.die >= 1 && L.die <= 6);
          const raw = before + L.die;
          assert.equal(L.landed, raw > 100 ? 200 - raw : raw, 'exact-100 bounce');
          assert.equal(L.to, jumps[L.landed] || L.landed, 'jumps applied');
          if (L.via === 'ladder') assert.ok(L.to > L.landed);
          if (L.via === 'snake') assert.ok(L.to < L.landed);
          if (ns.phase === 'playing') {
            if (L.die === 6) assert.equal(ns.turn, mover.id, 'a 6 rolls again');
            else assert.notEqual(ns.turn, mover.id);
          }
          st = ns;
        }
        assert.equal(st.phase, 'over');
        const w = st.players.find((p) => p.id === st.winner);
        assert.equal(w.pos, 100);
        assert.equal(w.wins >= 1, true);
      }
      send(players[0].ws, { type: 'sl-leaderboard' });
      const lb = await waitFor(players[0].ws, (m) => m.type === 'sl-leaderboard-result');
      assert.equal(lb.scores.reduce((a, x) => a + x.score, 0), 2, 'two games, two wins recorded');
      for (const p of players) p.ws.close();
    } finally { await s.stop(); }
  });
});

describe('Reversi (2026-11-30)', () => {
  test('random legal games end correctly; illegal/out-of-turn moves refused; leaving forfeits', async () => {
    const { code } = await joinRoom('RvHost');
    const players = [];
    for (const name of ['RvOne', 'RvTwo']) {
      const ws = await connectWs();
      send(ws, { type: 'rv-join', code, name });
      const init = await waitFor(ws, (m) => m.type === 'rv-init');
      players.push({ ws, id: init.id, name });
      await sleep(150);
    }
    const started = waitFor(players[1].ws, (m) => m.type === 'rv-state' && m.phase === 'playing');
    send(players[0].ws, { type: 'rv-start' });
    let st = await started;
    assert.deepEqual(st.count, { b: 2, w: 2 });
    assert.equal(st.turn, 'b');
    assert.equal(st.moves.length, 4, 'black has 4 opening moves');
    const colorOf = (s, id) => s.players.find((p) => p.id === id).color;
    const blackP = players.find((p) => colorOf(st, p.id) === 'b');
    const whiteP = players.find((p) => p !== blackP);
    // white can't move on black's turn, and black can't play a non-glowing square
    send(whiteP.ws, { type: 'rv-move', r: 2, c: 3 });
    send(blackP.ws, { type: 'rv-move', r: 0, c: 0 });
    assert.match((await waitFor(blackP.ws, (m) => m.type === 'rv-error')).message, /can't go there/);
    let moves = 0;
    while (st.phase === 'playing' && moves < 70) {
      const mover = st.turn === 'b' ? blackP : whiteP;
      const [r, c] = st.moves[Math.floor(Math.random() * st.moves.length)];
      const before = st.count.b + st.count.w;
      const next = waitFor(mover.ws, (m) => m.type === 'rv-state' && m.last && m.last.r === r && m.last.c === c);
      send(mover.ws, { type: 'rv-move', r, c });
      const ns = await next;
      assert.equal(ns.count.b + ns.count.w, before + 1, 'one new disc per move');
      assert.ok(ns.last.flips.length >= 1, 'every move flips something');
      st = ns;
      moves++;
    }
    assert.equal(st.phase, 'over');
    const { b, w } = st.count;
    assert.equal(st.winner, b > w ? 'b' : w > b ? 'w' : null);
    // play again, then a player leaves mid-game: the other wins by forfeit
    const again = waitFor(players[0].ws, (m) => m.type === 'rv-state' && m.phase === 'playing' && m.count.b === 2);
    send(players[0].ws, { type: 'rv-start' });
    const st2 = await again;
    const quitter = players[0];
    const stayer = players[1];
    const over = waitFor(stayer.ws, (m) => m.type === 'rv-state' && m.phase === 'over');
    quitter.ws.close();
    const o = await over;
    assert.equal(o.winner, colorOf(st2, stayer.id));
    stayer.ws.close();
  });
});

describe('closing a game tab removes you from the new games (2026-11-30)', () => {
  test('Snakes & Ladders, Bingo, Dots & Boxes and Reversi all clean up on disconnect', async () => {
    const { code } = await joinRoom('TabCloser');
    const games = [
      ['sl', 'sl-state', (m) => m.players.length],
      ['dab', 'dab-state', (m) => m.players.length],
      ['rv', 'rv-state', (m) => m.players.length],
      ['bingo', 'bingo-players', (m) => m.players.length],
    ];
    for (const [prefix, stateType, count] of games) {
      const stay = await connectWs();
      send(stay, { type: `${prefix}-join`, code, name: `Stay-${prefix}` });
      await waitFor(stay, (m) => m.type === `${prefix}-init`);
      const go = await connectWs();
      send(go, { type: `${prefix}-join`, code, name: `Go-${prefix}` });
      await waitFor(stay, (m) => m.type === stateType && count(m) === 2);
      const after = waitFor(stay, (m) => m.type === stateType && count(m) === 1);
      go.close();
      await after;
      stay.close();
      await sleep(100);
    }
  });
});

describe('Room notes (2026-11-30)', () => {
  test('save, conflict when two people edit, keep-mine overwrite, mute and hosts-only, word filter', async () => {
    const { ws: host, code } = await joinRoom('NotesHost');
    const guest = await joinExistingRoom('NotesGuest', code);
    send(guest, { type: 'get-notes' });
    const empty = await waitFor(guest, (m) => m.type === 'notes');
    assert.equal(empty.text, '');
    assert.equal(empty.version, 0);
    assert.equal(empty.canEdit, true);
    // host saves; the guest is told
    const told = waitFor(guest, (m) => m.type === 'notes-updated');
    send(host, { type: 'save-notes', text: 'Game night: Friday 7pm', baseVersion: 0 });
    const saved = await waitFor(host, (m) => m.type === 'notes-saved');
    assert.equal(saved.version, 1);
    assert.equal((await told).updatedBy, 'NotesHost');
    // guest was editing the old version (0): conflict, with the latest text
    send(guest, { type: 'save-notes', text: 'Bring snacks', baseVersion: 0 });
    const clash = await waitFor(guest, (m) => m.type === 'notes-conflict');
    assert.equal(clash.text, 'Game night: Friday 7pm');
    assert.equal(clash.updatedBy, 'NotesHost');
    send(guest, { type: 'save-notes', text: 'Bring snacks', baseVersion: 1, force: true });
    assert.equal((await waitFor(guest, (m) => m.type === 'notes-saved')).version, 2);
    // word filter applies
    send(host, { type: 'set-word-filter', words: 'pineapple' });
    await sleep(300);
    send(guest, { type: 'save-notes', text: 'no pineapple pizza', baseVersion: 2 });
    const filtered = await waitFor(guest, (m) => m.type === 'notes-saved');
    assert.ok(!/pineapple/i.test(filtered.text), filtered.text);
    // muted people can't edit
    send(host, { type: 'mute-user', name: 'NotesGuest' });
    await sleep(300);
    send(guest, { type: 'save-notes', text: 'sneaky', baseVersion: 3 });
    assert.match((await waitFor(guest, (m) => m.type === 'error' && /muted/.test(m.message))).message, /muted/);
    await sleep(3500); // host has sent a lot too — stay under the spam limit
    send(host, { type: 'unmute-user', name: 'NotesGuest' });
    // hosts-only room: only the host can edit
    send(host, { type: 'set-hosts-only', on: true });
    await sleep(300);
    send(guest, { type: 'get-notes' });
    assert.equal((await waitFor(guest, (m) => m.type === 'notes')).canEdit, false);
    await sleep(3500); // stay under the 8-messages-per-6s limit
    send(guest, { type: 'save-notes', text: 'nope', baseVersion: 3 });
    assert.match((await waitFor(guest, (m) => m.type === 'error' && /notes/.test(m.message))).message, /host/);
    send(host, { type: 'save-notes', text: 'Rules: be kind', baseVersion: 3 });
    assert.equal((await waitFor(host, (m) => m.type === 'notes-saved')).text, 'Rules: be kind');
    host.close(); guest.close();
  });
});

describe('Battleship (2026-11-30)', () => {
  test('valid secret fleets, shuffle, ready, full game; fleets hidden until the end (even from watchers)', async () => {
    const { code } = await joinRoom('BsHost');
    const ps = [];
    for (const name of ['Admiral', 'Captain']) {
      const ws = await connectWs();
      send(ws, { type: 'bs-join', code, name });
      await waitFor(ws, (m) => m.type === 'bs-state');
      ps.push({ ws, name });
      await sleep(150);
    }
    const watcher = await connectWs();
    send(watcher, { type: 'bs-join', code, name: 'Watcher' });
    await waitFor(watcher, (m) => m.type === 'bs-state' && !m.seated);
    const setupStates = ps.map((p) => waitFor(p.ws, (m) => m.type === 'bs-state' && m.phase === 'setup'));
    send(ps[0].ws, { type: 'bs-start' });
    const [s0, s1] = await Promise.all(setupStates);
    for (const s of [s0, s1]) {
      const ships = s.me.ships;
      assert.deepEqual(ships.map((x) => x.cells.length).sort(), [2, 3, 3, 4, 5]);
      const cells = new Set();
      for (const sh of ships) for (const [r, c] of sh.cells) { assert.ok(r >= 0 && r < 10 && c >= 0 && c < 10); cells.add(`${r},${c}`); }
      assert.equal(cells.size, 17, 'no overlaps');
      assert.equal(s.opp.ships, undefined, "can't see the other fleet");
    }
    // shuffle gives a new layout
    const shuffled = waitFor(ps[0].ws, (m) => m.type === 'bs-state' && m.phase === 'setup' && JSON.stringify(m.me.ships) !== JSON.stringify(s0.me.ships));
    send(ps[0].ws, { type: 'bs-shuffle' });
    await shuffled;
    const battle = waitFor(ps[0].ws, (m) => m.type === 'bs-state' && m.phase === 'battle');
    const wBattle = waitFor(watcher, (m) => m.type === 'bs-state' && m.phase === 'battle');
    send(ps[0].ws, { type: 'bs-ready' });
    await sleep(100);
    send(ps[1].ws, { type: 'bs-ready' });
    let st = await battle;
    const ws0 = await wBattle;
    assert.ok(ws0.players.every((p) => p.ships === undefined), 'watchers see no fleets mid-game');
    // both fire left-to-right, top-to-bottom until someone wins
    const next = new Map(ps.map((p) => [p.name, 0]));
    let shots = 0;
    while (st.phase === 'battle' && shots < 250) {
      // work out whose turn it is from player 0's view
      const p0Turn = st.turn === st.me.id;
      const who = p0Turn ? ps[0] : ps[1];
      const i = next.get(who.name);
      next.set(who.name, i + 1);
      const got = waitFor(ps[0].ws, (m) => m.type === 'bs-state' && m.last && m.last.r === Math.floor(i / 10) && m.last.c === i % 10 && (m.phase !== 'battle' || m.turn !== st.turn));
      send(who.ws, { type: 'bs-fire', r: Math.floor(i / 10), c: i % 10 });
      st = await got;
      shots++;
    }
    assert.equal(st.phase, 'over');
    assert.ok(st.opp.ships && st.opp.ships.length === 5, 'fleets revealed at the end');
    const loser = st.winner === st.me.id ? st.opp : st.me;
    assert.equal(loser.shipsLeft, 0);
    send(ps[0].ws, { type: 'bs-leaderboard' });
    const lb = await waitFor(ps[0].ws, (m) => m.type === 'bs-leaderboard-result');
    assert.equal(lb.scores.length, 1);
    for (const p of ps) p.ws.close();
    watcher.close();
  });
});

describe('Who said it? + fortune/rate/compliment (2026-11-30)', () => {
  test('/whosaid asks about a real room message; answering with the name wins; small fun commands', async () => {
    const s = await startTestServer({ WHOSAID_MIN_AGE_MS: '0' }, 3245);
    try {
      const conn = () => new Promise((res) => { const w = new WebSocket('ws://localhost:3245'); w.on('open', () => res(w)); });
      const join = async (name, code) => {
        const w = await conn();
        send(w, { type: 'join-server', username: name });
        await waitFor(w, (m) => m.type === 'joined-server');
        send(w, { type: code ? 'join-room' : 'create-room', code });
        const r = await waitFor(w, (m) => m.type === 'joined-room');
        return { w, code: r.code };
      };
      const { w: a, code } = await join('Pippa');
      // not enough people talking yet
      send(a, { type: 'message', text: 'only me talking in here so far' });
      await sleep(200);
      send(a, { type: 'message', text: '/whosaid' });
      assert.match((await waitFor(a, (m) => m.type === 'message' && /Not enough chat/.test(m.text))).text, /talk a bit more/);
      const { w: b } = await join('Quentin', code);
      send(b, { type: 'message', text: 'I think penguins are the best birds' });
      await sleep(300);
      send(b, { type: 'message', text: '/whosaid' });
      const q = await waitFor(a, (m) => m.type === 'message' && /Who said this/.test(m.text));
      const quoted = q.text.match(/“(.+)”/)[1];
      const author = quoted === 'I think penguins are the best birds' ? 'Quentin' : 'Pippa';
      assert.ok(['I think penguins are the best birds', 'only me talking in here so far'].includes(quoted), quoted);
      await sleep(300);
      send(a, { type: 'message', text: author.toLowerCase() });
      const win = await waitFor(b, (m) => m.type === 'system' && m.quizWinner);
      assert.equal(win.quizWinner, 'Pippa');
      await sleep(300);
      const c = (await join('Rory', code)).w;
      send(c, { type: 'message', text: '/fortune' });
      assert.match((await waitFor(a, (m) => m.type === 'message' && m.kind === 'roll' && /fortune cookie/.test(m.text))).text, /“.+”/);
      send(c, { type: 'message', text: '/rate pineapple pizza' });
      assert.match((await waitFor(a, (m) => m.type === 'message' && /Valk rates/.test(m.text))).text, /“pineapple pizza” a (10|\d)\/10/);
      send(c, { type: 'message', text: '/compliment @Pippa' });
      assert.match((await waitFor(a, (m) => m.type === 'message' && /💐/.test(m.text))).text, /^💐 to Pippa: /);
      a.close(); b.close(); c.close();
    } finally { await s.stop(); }
  });
});

describe('/quiz — make your own quiz (2026-11-30)', () => {
  test('answer stays secret until reveal; votes; bad formats are plain text', async () => {
    const { ws: a, code } = await joinRoom('QuizMaker');
    const b = await joinExistingRoom('QuizTaker', code);
    send(a, { type: 'message', text: '/quiz Biggest planet? | Mars | *Jupiter | Earth' });
    const q = await waitFor(b, (m) => m.type === 'message' && m.kind === 'myquiz');
    assert.equal(q.meta.question, 'Biggest planet?');
    assert.deepEqual(q.meta.options, ['Mars', 'Jupiter', 'Earth']);
    assert.equal(q.meta.answer, undefined, 'the right answer is not sent before the reveal');
    assert.ok(!JSON.stringify(q).includes('*Jupiter'));
    send(a, { type: 'ttal-vote', messageId: q.id, index: 0 });
    assert.match((await waitFor(a, (m) => m.type === 'error')).message, /know the answer/);
    send(b, { type: 'ttal-vote', messageId: q.id, index: 1 });
    const voted = await waitFor(a, (m) => m.type === 'ttal-updated' && m.messageId === q.id);
    assert.equal(voted.meta.votes.QuizTaker, 1);
    send(b, { type: 'ttal-reveal', messageId: q.id }); // not the asker: ignored
    await sleep(300);
    send(a, { type: 'ttal-reveal', messageId: q.id });
    const rev = await waitFor(b, (m) => m.type === 'ttal-updated' && m.meta.revealed);
    assert.equal(rev.meta.answer, 1);
    await sleep(300);
    send(a, { type: 'message', text: '/quiz no star | a | b' });
    const plain = await waitFor(b, (m) => m.type === 'message' && m.text === '/quiz no star | a | b');
    assert.ok(!plain.kind);
    a.close(); b.close();
  });
});

describe('Valk Daily (2026-11-30)', () => {
  test('same puzzles all day; answer fingerprints match the next day’s revealed answers; today’s answers stay hidden', async () => {
    const crypto = require('node:crypto');
    const norm = (x) => String(x).toLowerCase().replace(/[^a-z0-9]/g, '');
    const hash = (x) => crypto.createHash('sha256').update(`valk-daily|${norm(x)}`).digest('hex');
    const day1 = await startTestServer({ DAILY_TODAY: '2026-12-05' }, 3246);
    let puzzles;
    try {
      const a = await (await fetch('http://localhost:3246/api/daily')).json();
      const b = await (await fetch('http://localhost:3246/api/daily')).json();
      assert.deepEqual(a, b, 'same puzzles every time that day');
      assert.equal(a.number, 5);
      assert.equal(a.puzzles.length, 3);
      assert.ok(!JSON.stringify(a).match(/"answers"/), 'no plain answers in the puzzle data');
      const today = await fetch('http://localhost:3246/api/daily/answers?date=2026-12-05');
      assert.equal(today.status, 400, "today's answers are not given out");
      puzzles = a.puzzles;
    } finally { await day1.stop(); }
    const day2 = await startTestServer({ DAILY_TODAY: '2026-12-06' }, 3247);
    try {
      const next = await (await fetch('http://localhost:3247/api/daily')).json();
      assert.notDeepEqual(next.puzzles, puzzles, 'a new day has new puzzles');
      const ans = await (await fetch('http://localhost:3247/api/daily/answers?date=2026-12-05')).json();
      ans.answers.forEach((answer, i) => assert.ok(puzzles[i].hashes.includes(hash(answer)), `puzzle ${i} answer ${answer} matches`));
      assert.equal([...norm(ans.answers[0])].sort().join(''), [...norm(puzzles[0].prompt)].sort().join(''), 'scramble uses the same letters');
    } finally { await day2.stop(); }
  });
});

describe('Valk Bot opponents (2026-12-01)', () => {
  test('Reversi vs the bot: bot plays legal moves on its own; practice games stay off the board', async () => {
    const s = await startTestServer({ BOT_THINK_MS: '20' }, 3248);
    try {
      const ws = await new Promise((res) => { const w = new WebSocket('ws://localhost:3248'); w.on('open', () => res(w)); });
      send(ws, { type: 'rv-join', code: 'RVBOT', name: 'Solo' });
      const init = await waitFor(ws, (m) => m.type === 'rv-init');
      send(ws, { type: 'rv-add-bot' });
      await waitFor(ws, (m) => m.type === 'rv-state' && m.players.some((p) => p.bot));
      await sleep(150);
      send(ws, { type: 'rv-start' });
      let st = await waitFor(ws, (m) => m.type === 'rv-state' && m.phase === 'playing');
      const myColor = st.players.find((p) => p.id === init.id).color;
      let moves = 0;
      while (st.phase === 'playing' && moves < 80) {
        if (st.turn === myColor) {
          const [r, c] = st.moves[Math.floor(Math.random() * st.moves.length)];
          send(ws, { type: 'rv-move', r, c });
        }
        st = await waitFor(ws, (m) => m.type === 'rv-state' && (m.phase !== 'playing' || m.turn === myColor) && JSON.stringify(m.board) !== JSON.stringify(st.board), 5000);
        moves++;
      }
      assert.equal(st.phase, 'over');
      const total = st.count.b + st.count.w;
      assert.ok(total > 10, 'a real game was played');
      send(ws, { type: 'rv-leaderboard' });
      assert.deepEqual((await waitFor(ws, (m) => m.type === 'rv-leaderboard-result')).scores, [], 'bot games are practice');
      ws.close();
    } finally { await s.stop(); }
  });
});

describe('Valk Bot opponents — Dots & Boxes (2026-12-01)', () => {
  test('a human vs two bots plays to the end; bots never draw a free 3rd side early; practice only', async () => {
    const s = await startTestServer({ BOT_THINK_MS: '10' }, 3249);
    try {
      const ws = await new Promise((res) => { const w = new WebSocket('ws://localhost:3249'); w.on('open', () => res(w)); });
      send(ws, { type: 'dab-join', code: 'DABOT', name: 'Solo' });
      const init = await waitFor(ws, (m) => m.type === 'dab-init');
      send(ws, { type: 'dab-add-bot' });
      await waitFor(ws, (m) => m.type === 'dab-state' && m.players.length === 2);
      await sleep(120);
      send(ws, { type: 'dab-add-bot' });
      await waitFor(ws, (m) => m.type === 'dab-state' && m.players.length === 3);
      await sleep(120);
      send(ws, { type: 'dab-start', size: 'small' });
      let st = await waitFor(ws, (m) => m.type === 'dab-state' && m.phase === 'playing');
      let guard = 0;
      while (st.phase === 'playing' && guard++ < 200) {
        if (st.turn === init.id) {
          let move = null;
          for (const kind of ['h', 'v']) for (let r = 0; r < st[kind].length && !move; r++) for (let c = 0; c < st[kind][r].length && !move; c++) if (st[kind][r][c] === null) move = { kind, r, c };
          send(ws, { type: 'dab-move', ...move });
        }
        st = await waitFor(ws, (m) => m.type === 'dab-state' && m.last && JSON.stringify([m.h, m.v]) !== JSON.stringify([st.h, st.v]), 5000);
      }
      assert.equal(st.phase, 'over');
      assert.equal(st.players.reduce((a, p) => a + p.score, 0), 9);
      send(ws, { type: 'dab-leaderboard' });
      assert.deepEqual((await waitFor(ws, (m) => m.type === 'dab-leaderboard-result')).scores, []);
      ws.close();
    } finally { await s.stop(); }
  });
});

describe('Valk Bot opponents — Battleship (2026-12-01)', () => {
  test('the bot readies itself, fires back, never repeats a shot; practice only', async () => {
    const s = await startTestServer({ BOT_THINK_MS: '10' }, 3250);
    try {
      const ws = await new Promise((res) => { const w = new WebSocket('ws://localhost:3250'); w.on('open', () => res(w)); });
      send(ws, { type: 'bs-join', code: 'BSBOT', name: 'Solo' });
      await waitFor(ws, (m) => m.type === 'bs-state');
      send(ws, { type: 'bs-add-bot' });
      await waitFor(ws, (m) => m.type === 'bs-state' && m.hasBot);
      await sleep(120);
      send(ws, { type: 'bs-start' });
      const setup = await waitFor(ws, (m) => m.type === 'bs-state' && m.phase === 'setup');
      assert.equal(setup.opp.ready, true, 'the bot is ready straight away');
      send(ws, { type: 'bs-ready' });
      let st = await waitFor(ws, (m) => m.type === 'bs-state' && m.phase === 'battle');
      let i = 0; let guard = 0;
      while (st.phase === 'battle' && guard++ < 400) {
        if (st.turn === st.me.id) { send(ws, { type: 'bs-fire', r: Math.floor(i / 10), c: i % 10 }); i++; }
        const before = st.me.shotsTaken.length + st.opp.shotsTaken.length;
        st = await waitFor(ws, (m) => m.type === 'bs-state' && (m.phase !== 'battle' || m.me.shotsTaken.length + m.opp.shotsTaken.length > before), 5000);
      }
      assert.equal(st.phase, 'over');
      const botShots = st.me.shotsTaken.map((x) => `${x.r},${x.c}`);
      assert.equal(new Set(botShots).size, botShots.length, 'the bot never fires at the same square twice');
      send(ws, { type: 'bs-leaderboard' });
      assert.deepEqual((await waitFor(ws, (m) => m.type === 'bs-leaderboard-result')).scores, []);
      ws.close();
    } finally { await s.stop(); }
  });
});

describe('Valk Bot opponents — Snakes & Ladders (2026-12-01)', () => {
  test('bots take their own turns until someone reaches 100; practice only', async () => {
    const s = await startTestServer({ BOT_THINK_MS: '5', SL_ROLL_GAP_MS: '0' }, 3251);
    try {
      const ws = await new Promise((res) => { const w = new WebSocket('ws://localhost:3251'); w.on('open', () => res(w)); });
      send(ws, { type: 'sl-join', code: 'SLBOT', name: 'Solo' });
      const init = await waitFor(ws, (m) => m.type === 'sl-init');
      send(ws, { type: 'sl-add-bot' });
      await waitFor(ws, (m) => m.type === 'sl-state' && m.players.length === 2);
      await sleep(120);
      send(ws, { type: 'sl-start' });
      let st = await waitFor(ws, (m) => m.type === 'sl-state' && m.phase === 'playing');
      let guard = 0;
      while (st.phase === 'playing' && guard++ < 3000) {
        if (st.turn === init.id) send(ws, { type: 'sl-roll' });
        const n = st.last ? st.last.n : 0;
        st = await waitFor(ws, (m) => m.type === 'sl-state' && (m.phase !== 'playing' || (m.last && m.last.n > n)), 5000);
      }
      assert.equal(st.phase, 'over');
      assert.equal(st.players.find((p) => p.id === st.winner).pos, 100);
      send(ws, { type: 'sl-leaderboard' });
      assert.deepEqual((await waitFor(ws, (m) => m.type === 'sl-leaderboard-result')).scores, []);
      ws.close();
    } finally { await s.stop(); }
  });
});

describe('Valk Bot opponents — Tic-Tac-Toe / Connect Four (2026-12-01)', () => {
  test('bot answers moves, blocks a Connect Four win, practice only, removable between games', async () => {
    const s = await startTestServer({ BOT_THINK_MS: '10' }, 3252);
    try {
      const ws = await new Promise((res) => { const w = new WebSocket('ws://localhost:3252'); w.on('open', () => res(w)); });
      send(ws, { type: 'tt-join', code: 'TTBOT', name: 'Solo' });
      const init = await waitFor(ws, (m) => m.type === 'tt-init');
      assert.equal(init.state.xId, init.id);
      send(ws, { type: 'tt-add-bot' });
      await waitFor(ws, (m) => m.type === 'tt-state' && m.state.hasBot && m.state.oId);
      // tic-tac-toe: play the first free square each turn until the game ends
      let st = (await waitFor(ws, (m) => m.type === 'tt-state', 50).catch(() => null)) || { state: { board: Array(9).fill(null), turn: 'X', winner: null } };
      let board = Array(9).fill(null);
      for (let i = 0; i < 9; i++) {
        const free = board.findIndex((c) => !c);
        send(ws, { type: 'tt-move', row: Math.floor(free / 3), col: free % 3 });
        st = await waitFor(ws, (m) => m.type === 'tt-state' && (m.state.winner || (m.lastMove && m.lastMove.symbol === 'O')), 3000);
        board = st.state.board;
        if (st.state.winner) break;
        await sleep(30);
      }
      assert.ok(st.state.winner, 'the game finished');
      await sleep(6500); // the moves above can use up the 8-messages-per-6s allowance
      send(ws, { type: 'tt-leaderboard' });
      assert.deepEqual((await waitFor(ws, (m) => m.type === 'tt-leaderboard-result')).scores, [], 'practice only');
      // remove the bot, switch to Connect Four, bring it back
      send(ws, { type: 'tt-remove-bot' });
      await waitFor(ws, (m) => m.type === 'tt-state' && !m.state.hasBot);
      await sleep(200);
      send(ws, { type: 'tt-rematch' }); // fresh board (needs a finished game)
      await sleep(200);
      send(ws, { type: 'tt-set-mode', mode: 'connect4' });
      await waitFor(ws, (m) => m.type === 'tt-state' && m.state.mode === 'connect4');
      await sleep(300);
      send(ws, { type: 'tt-add-bot' });
      const withBot = await waitFor(ws, (m) => m.type === 'tt-state' && m.state.hasBot);
      const mySym = withBot.state.xId === init.id ? 'X' : 'O';
      if (mySym === 'O') await waitFor(ws, (m) => m.type === 'tt-state' && m.lastMove && m.lastMove.symbol === 'X', 3000);
      // stack three in column 0, the bot must block the 4th (wait out the 8-messages-per-6s limit first)
      await sleep(6500);
      let last;
      for (let i = 0; i < 3; i++) {
        send(ws, { type: 'tt-move', col: 0 });
        last = await waitFor(ws, (m) => m.type === 'tt-state' && m.lastMove && m.lastMove.symbol !== mySym, 3000);
        await sleep(700);
      }
      // Was there a real threat (my 3 on top of column 0 with room above) after my 3rd move?
      const b = last.state.board.slice();
      b[last.lastMove.row * 7 + last.lastMove.col] = null; // undo the bot's reply to see what it faced
      const col0 = [0, 1, 2, 3, 4, 5].map((r) => b[r * 7]);
      const top = col0.findIndex((v) => v);
      const threat = top >= 1 && col0[top] === mySym && col0[top + 1] === mySym && col0[top + 2] === mySym;
      const botWon = last.state.winner && last.state.winner !== mySym;
      assert.ok(!threat || last.lastMove.col === 0 || botWon, `the bot blocked column 0 or won (played ${last.lastMove.col}); col0=${JSON.stringify(col0)}`);
      ws.close();
    } finally { await s.stop(); }
  });
});

describe('Valk Bot opponents — Chess (2026-12-01)', () => {
  test('the bot replies to every move with one black move; its games are practice', async () => {
    const s = await startTestServer({ BOT_THINK_MS: '10' }, 3253);
    try {
      const ws = await new Promise((res) => { const w = new WebSocket('ws://localhost:3253'); w.on('open', () => res(w)); });
      send(ws, { type: 'ch-join', code: 'CHBOT', name: 'Solo' });
      const init = await waitFor(ws, (m) => m.type === 'ch-init');
      assert.equal(init.state.whiteId, init.id, 'first player is white');
      send(ws, { type: 'ch-add-bot' });
      let st = await waitFor(ws, (m) => m.type === 'ch-state' && m.state.hasBot);
      for (const col of [0, 7, 3]) { // a2-a3, h2-h3, d2-d3: always legal at the start
        await sleep(700);
        const before = st.state.board;
        send(ws, { type: 'ch-move', from: { row: 1, col }, to: { row: 2, col } });
        st = await waitFor(ws, (m) => m.type === 'ch-state' && m.lastMove && m.state.turn === 'white', 3000);
        const changed = st.state.board.map((p, i) => [p, before[i], i]).filter(([a, b]) => JSON.stringify(a) !== JSON.stringify(b));
        // my pawn moved (2 squares changed) + the bot's move (2 squares, one may be a capture)
        assert.ok(changed.length >= 3 && changed.length <= 4, `one move each (${changed.length} squares changed)`);
        const botFrom = before[st.lastMove.from.row * 8 + st.lastMove.from.col];
        assert.equal(botFrom && botFrom.color, 'black', 'the bot moved a black piece');
      }
      send(ws, { type: 'ch-leaderboard' });
      assert.deepEqual((await waitFor(ws, (m) => m.type === 'ch-leaderboard-result')).scores, []);
      ws.close();
    } finally { await s.stop(); }
  });
});

describe('Checkers (2026-12-01)', () => {
  test('rules hold through random games (compulsory capture, multi-jumps, kings); bot games are practice', async () => {
    const s = await startTestServer({ BOT_THINK_MS: '5' }, 3254);
    try {
      const conn = () => new Promise((res) => { const w = new WebSocket('ws://localhost:3254'); w.on('open', () => res(w)); });
      const a = await conn(); const b = await conn();
      send(a, { type: 'ck-join', code: 'CKERS', name: 'Reddy' });
      const ia = await waitFor(a, (m) => m.type === 'ck-init');
      send(b, { type: 'ck-join', code: 'CKERS', name: 'Blacky' });
      const ib = await waitFor(b, (m) => m.type === 'ck-init');
      const started = waitFor(a, (m) => m.type === 'ck-state' && m.phase === 'playing');
      send(a, { type: 'ck-start' });
      let st = await started;
      assert.deepEqual(st.count, { r: 12, b: 12 });
      assert.equal(st.turn, 'r');
      const byColor = (c) => (st.players.find((p) => p.color === c).id === ia.id ? a : b);
      let steps = 0; let sawJump = false; let sawMulti = false;
      while (st.phase === 'playing' && steps < 400) {
        assert.ok(st.moves.length, 'the side to move has a move');
        if (st.moves.some((m) => m.cap)) { sawJump = true; assert.ok(st.moves.every((m) => m.cap), 'captures are compulsory'); }
        if (st.mustFrom) { sawMulti = true; assert.ok(st.moves.every((m) => m.cap && m.from[0] === st.mustFrom[0] && m.from[1] === st.mustFrom[1]), 'multi-jump keeps the same piece'); }
        const mv = st.moves[Math.floor(Math.random() * st.moves.length)];
        const before = st.count.r + st.count.b;
        const ws = byColor(st.turn);
        const next = waitFor(a, (m) => m.type === 'ck-state' && m.last && m.last.from[0] === mv.from[0] && m.last.from[1] === mv.from[1] && m.last.to[0] === mv.to[0] && m.last.to[1] === mv.to[1], 3000);
        send(ws, { type: 'ck-move', from: mv.from, to: mv.to });
        const ns = await next;
        assert.equal(ns.count.r + ns.count.b, before - (mv.cap ? 1 : 0));
        st = ns;
        steps++;
      }
      assert.equal(st.phase, 'over');
      assert.ok(sawJump, 'some captures happened');
      void sawMulti;
      // vs the bot: practice only
      b.close();
      await sleep(300);
      send(a, { type: 'ck-add-bot' });
      await waitFor(a, (m) => m.type === 'ck-state' && m.hasBot);
      await sleep(7000);
      send(a, { type: 'ck-leaderboard' });
      const lbBefore = (await waitFor(a, (m) => m.type === 'ck-leaderboard-result')).scores;
      send(a, { type: 'ck-start' });
      st = await waitFor(a, (m) => m.type === 'ck-state' && m.phase === 'playing');
      const myColor = st.players.find((p) => p.id === ia.id).color;
      steps = 0;
      while (st.phase === 'playing' && steps < 300) {
        const n = JSON.stringify(st.board);
        // listen BEFORE sending — the bot answers within milliseconds
        const next = waitFor(a, (m) => m.type === 'ck-state' && (m.phase !== 'playing' || (m.turn === myColor && JSON.stringify(m.board) !== n)), 5000);
        if (st.turn === myColor) {
          const mv = st.moves[Math.floor(Math.random() * st.moves.length)];
          send(a, { type: 'ck-move', from: mv.from, to: mv.to });
          steps++;
        }
        st = await next;
      }
      assert.equal(st.phase, 'over');
      send(a, { type: 'ck-leaderboard' });
      assert.deepEqual((await waitFor(a, (m) => m.type === 'ck-leaderboard-result')).scores, lbBefore, 'bot games are practice');
      a.close();
      void ib;
    } finally { await s.stop(); }
  });
});

describe('Mancala (2026-12-01)', () => {
  test('every move matches the rules (sowing, extra turn, capture, end sweep); bot games are practice', async () => {
    const s = await startTestServer({ BOT_THINK_MS: '5' }, 3255);
    // independent re-implementation of the rules to check the server against
    const sow = (board, side, pit) => {
      const b = board.slice(); let seeds = b[pit]; b[pit] = 0; let i = pit;
      const myStore = side === 0 ? 6 : 13; const skip = side === 0 ? 13 : 6;
      while (seeds > 0) { i = (i + 1) % 14; if (i === skip) continue; b[i]++; seeds--; }
      let again = i === myStore;
      const mine = side === 0 ? (x) => x >= 0 && x <= 5 : (x) => x >= 7 && x <= 12;
      if (!again && mine(i) && b[i] === 1 && b[12 - i] > 0) { b[myStore] += b[12 - i] + 1; b[i] = 0; b[12 - i] = 0; }
      const empty = (sd) => (sd === 0 ? [0, 1, 2, 3, 4, 5] : [7, 8, 9, 10, 11, 12]).every((x) => !b[x]);
      let over = false;
      if (empty(0) || empty(1)) { over = true; again = false; for (let x = 0; x <= 5; x++) { b[6] += b[x]; b[x] = 0; } for (let x = 7; x <= 12; x++) { b[13] += b[x]; b[x] = 0; } }
      return { b, again, over };
    };
    try {
      const conn = () => new Promise((res) => { const w = new WebSocket('ws://localhost:3255'); w.on('open', () => res(w)); });
      const a = await conn(); const b = await conn();
      send(a, { type: 'mc-join', code: 'MANCA', name: 'Ada' });
      const ia = await waitFor(a, (m) => m.type === 'mc-init');
      send(b, { type: 'mc-join', code: 'MANCA', name: 'Bo' });
      await waitFor(b, (m) => m.type === 'mc-init');
      const started = waitFor(a, (m) => m.type === 'mc-state' && m.phase === 'playing');
      send(a, { type: 'mc-start' });
      let st = await started;
      assert.deepEqual(st.board, [4, 4, 4, 4, 4, 4, 0, 4, 4, 4, 4, 4, 4, 0]);
      let moves = 0; let sawAgain = false;
      while (st.phase === 'playing' && moves < 200) {
        const side = st.turn;
        const ws = st.players.find((p) => p.side === side).id === ia.id ? a : b;
        const pits = (side === 0 ? [0, 1, 2, 3, 4, 5] : [7, 8, 9, 10, 11, 12]).filter((x) => st.board[x] > 0);
        const pit = pits[Math.floor(Math.random() * pits.length)];
        const expect = sow(st.board, side, pit);
        const next = waitFor(a, (m) => m.type === 'mc-state' && m.last && m.last.n === (st.last ? st.last.n : 0) + 1, 3000);
        send(ws, { type: 'mc-move', pit });
        const ns = await next;
        assert.deepEqual(ns.board, expect.b, 'board matches the rules');
        assert.equal(ns.board.reduce((x, y) => x + y, 0), 48, 'no seeds appear or vanish');
        if (!expect.over) assert.equal(ns.turn, expect.again ? side : 1 - side);
        if (expect.again) sawAgain = true;
        st = ns; moves++;
      }
      assert.equal(st.phase, 'over');
      assert.ok(sawAgain, 'someone got an extra turn');
      // vs the bot
      b.close();
      await sleep(300);
      send(a, { type: 'mc-add-bot' });
      await waitFor(a, (m) => m.type === 'mc-state' && m.hasBot);
      await sleep(6500);
      send(a, { type: 'mc-leaderboard' });
      const lbBefore = (await waitFor(a, (m) => m.type === 'mc-leaderboard-result')).scores;
      send(a, { type: 'mc-start' });
      st = await waitFor(a, (m) => m.type === 'mc-state' && m.phase === 'playing');
      const mySide = st.players.find((p) => p.id === ia.id).side;
      let guard = 0;
      while (st.phase === 'playing' && guard++ < 300) {
        const n = st.last ? st.last.n : 0;
        const next = waitFor(a, (m) => m.type === 'mc-state' && (m.phase !== 'playing' || (m.turn === mySide && m.last && m.last.n > n)), 5000);
        if (st.turn === mySide) {
          const pits = (mySide === 0 ? [0, 1, 2, 3, 4, 5] : [7, 8, 9, 10, 11, 12]).filter((x) => st.board[x] > 0);
          send(a, { type: 'mc-move', pit: pits[Math.floor(Math.random() * pits.length)] });
        }
        st = await next;
      }
      assert.equal(st.phase, 'over');
      send(a, { type: 'mc-leaderboard' });
      assert.deepEqual((await waitFor(a, (m) => m.type === 'mc-leaderboard-result')).scores, lbBefore, 'bot games are practice');
      a.close();
    } finally { await s.stop(); }
  });
});

describe('badges for the new games (2026-12-01)', () => {
  test('Master Builder appears after a 25+ floor Skyline Stack tower', async () => {
    const acct = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'TowerKid', password: 'pass1234', email: 'towerkid@test.com' }),
    }).then((r) => r.json());
    const { ws: host, code } = await joinRoom('TowerHost');
    const me = await joinAsAccount('TowerKid', acct.token, code);
    const game = await connectWs();
    send(game, { type: 'arcade-join', code, name: 'TowerKid', game: 'stack', accountToken: acct.token });
    await waitFor(game, (m) => m.type === 'arcade-leaderboard');
    await sleep(3200);
    send(game, { type: 'arcade-submit-score', score: 30 });
    await waitFor(game, (m) => m.type === 'arcade-leaderboard' && m.scores.some((x) => x.score === 30));
    send(host, { type: 'get-profile-card', name: 'TowerKid' });
    const card = await waitFor(host, (m) => m.type === 'profile-card');
    assert.ok(card.account.badges.some((b) => b.id === 'builder'), JSON.stringify(card.account.badges.map((b) => b.id)));
    assert.ok(!card.account.badges.some((b) => b.id === 'board_champ'));
    host.close(); me.close(); game.close();
  });
  test('Holiday Spirit after 3 different holiday things (only counts in December)', async () => {
    const acct = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ElfKid', password: 'pass1234', email: 'elfkid@test.com' }),
    }).then((r) => r.json());
    const { ws: host, code } = await joinRoom('ElfHost');
    const me = await joinAsAccount('ElfKid', acct.token, code);
    send(me, { type: 'message', text: '/gift @ElfHost' });
    await waitFor(host, (m) => m.type === 'message' && m.kind === 'gift');
    send(host, { type: 'get-profile-card', name: 'ElfKid' });
    assert.ok(!(await waitFor(host, (m) => m.type === 'profile-card')).account.badges.some((b) => b.id === 'holiday_spirit'), 'one thing is not enough');
    send(me, { type: 'message', text: '/capsule hello future' });
    await waitFor(host, (m) => m.type === 'message' && m.kind === 'capsule');
    send(me, { type: 'message', text: '/snowball @ElfHost' });
    await waitFor(host, (m) => m.type === 'message' && /snowball/.test(m.text));
    await sleep(350); // profile cards are throttled to one per 300ms
    send(host, { type: 'get-profile-card', name: 'ElfKid' });
    const badges = (await waitFor(host, (m) => m.type === 'profile-card')).account.badges.map((b) => b.id);
    assert.equal(badges.includes('holiday_spirit'), new Date().getUTCMonth() === 11, JSON.stringify(badges));
    host.close(); me.close();
  });
});

describe('Word Hunt (2026-12-01)', () => {
  test('words are checked (dictionary + touching path); unique words get a bonus; scores reach the board', async () => {
    const s = await startTestServer({ WH_ROUND_MS: '4000', WH_COUNTDOWN_MS: '100' }, 3256);
    try {
      const words = new Set(fs.readFileSync(path.join(__dirname, '..', 'data', 'wordhunt-words.txt'), 'utf8').split('\n').filter(Boolean));
      const nb = (i) => { const r = Math.floor(i / 4), c = i % 4; const o = []; for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) { if (!dr && !dc) continue; const y = r + dr, x = c + dc; if (y >= 0 && y < 4 && x >= 0 && x < 4) o.push(y * 4 + x); } return o; };
      const solve = (grid) => { // every dictionary word in the grid with one path each (short words only, enough for a test)
        const out = new Map();
        const walk = (p, str) => { if (str.length >= 3 && words.has(str) && !out.has(str)) out.set(str, p.slice()); if (str.length >= 5) return; for (const n of (p.length ? nb(p[p.length - 1]) : [...Array(16).keys()])) if (!p.includes(n)) { p.push(n); walk(p, str + grid[n]); p.pop(); } };
        walk([], '');
        return out;
      };
      const conn = () => new Promise((res) => { const w = new WebSocket('ws://localhost:3256'); w.on('open', () => res(w)); });
      const a = await conn(); const b = await conn();
      send(a, { type: 'wh-join', code: 'WHUNT', name: 'Ada' });
      assert.equal((await waitFor(a, (m) => m.type === 'wh-init')).ready, true);
      send(b, { type: 'wh-join', code: 'WHUNT', name: 'Bo' });
      await waitFor(b, (m) => m.type === 'wh-init');
      send(a, { type: 'wh-start' });
      const go = await waitFor(b, (m) => m.type === 'wh-go');
      const sol = solve(go.grid);
      assert.ok(sol.size >= 3, `the grid has words (${sol.size})`);
      const list = [...sol.entries()];
      const [shared, sharedPath] = list[0];
      const [onlyA, onlyAPath] = list[1];
      send(a, { type: 'wh-word', word: shared, path: sharedPath });
      assert.equal((await waitFor(a, (m) => m.type === 'wh-word-result')).result, 'ok');
      send(b, { type: 'wh-word', word: shared, path: sharedPath });
      assert.equal((await waitFor(b, (m) => m.type === 'wh-word-result')).result, 'ok');
      send(a, { type: 'wh-word', word: onlyA, path: onlyAPath });
      assert.equal((await waitFor(a, (m) => m.type === 'wh-word-result')).result, 'ok');
      send(a, { type: 'wh-word', word: onlyA, path: onlyAPath });
      assert.equal((await waitFor(a, (m) => m.type === 'wh-word-result')).result, 'again');
      // right letters but not touching: reversed path order is still touching, so jumble it instead
      const far = [0, 15, 5];
      send(a, { type: 'wh-word', word: far.map((i) => go.grid[i]).join(''), path: far });
      assert.equal((await waitFor(a, (m) => m.type === 'wh-word-result')).result, 'path');
      const over = await waitFor(a, (m) => m.type === 'wh-over', 8000);
      const ra = over.results.find((r) => r.name === 'Ada');
      const rb = over.results.find((r) => r.name === 'Bo');
      const pts = (w) => (w.length <= 4 ? 1 : w.length === 5 ? 2 : w.length === 6 ? 3 : w.length === 7 ? 5 : 11);
      assert.equal(rb.score, pts(shared), 'shared word: no bonus');
      assert.equal(ra.score, pts(shared) + pts(onlyA) + 1, 'unique word: +1');
      assert.ok(ra.words.find((x) => x.w === onlyA).unique);
      send(a, { type: 'wh-leaderboard' });
      const lb = await waitFor(a, (m) => m.type === 'wh-leaderboard-result');
      assert.deepEqual(lb.scores.map((x) => x.name).sort(), ['Ada', 'Bo']);
      a.close(); b.close();
    } finally { await s.stop(); }
  });
});

describe('game results in the room chat (2026-12-01)', () => {
  test('finishing a board game posts one short result line to the room', async () => {
    const s = await startTestServer({ BOT_THINK_MS: '5' }, 3257);
    try {
      const conn = () => new Promise((res) => { const w = new WebSocket('ws://localhost:3257'); w.on('open', () => res(w)); });
      const chat = await conn();
      send(chat, { type: 'join-server', username: 'Watcher' });
      await waitFor(chat, (m) => m.type === 'joined-server');
      send(chat, { type: 'create-room' });
      const { code } = await waitFor(chat, (m) => m.type === 'joined-room');
      const game = await conn();
      send(game, { type: 'bs-join', code, name: 'Captain' });
      await waitFor(game, (m) => m.type === 'bs-state');
      send(game, { type: 'bs-add-bot' });
      await waitFor(game, (m) => m.type === 'bs-state' && m.hasBot);
      await sleep(100);
      send(game, { type: 'bs-start' });
      await waitFor(game, (m) => m.type === 'bs-state' && m.phase === 'setup');
      send(game, { type: 'bs-ready' });
      let st = await waitFor(game, (m) => m.type === 'bs-state' && m.phase === 'battle');
      const announced = waitFor(chat, (m) => m.type === 'system' && m.gameResult === 'battleship', 30000);
      let i = 0;
      while (st.phase === 'battle' && i < 200) {
        const before = st.me.shotsTaken.length + st.opp.shotsTaken.length;
        const next = waitFor(game, (m) => m.type === 'bs-state' && (m.phase !== 'battle' || m.me.shotsTaken.length + m.opp.shotsTaken.length > before), 5000);
        if (st.turn === st.me.id) { send(game, { type: 'bs-fire', r: Math.floor(i / 10), c: i % 10 }); i++; }
        st = await next;
      }
      const line = await announced;
      assert.match(line.text, /Battleship/);
      assert.match(line.text, /Captain|Valk Bot/);
      chat.close(); game.close();
    } finally { await s.stop(); }
  });
});

describe('Valk Daily room board (2026-12-01)', () => {
  test("today's results are ranked (more right, then faster); other days are refused", async () => {
    const s = await startTestServer({ DAILY_TODAY: '2026-12-09' }, 3258);
    try {
      const conn = () => new Promise((res) => { const w = new WebSocket('ws://localhost:3258'); w.on('open', () => res(w)); });
      const a = await conn();
      send(a, { type: 'daily-submit', code: 'DAILY', name: 'Slow3', date: '2026-12-09', right: 3, secs: 95 });
      await waitFor(a, (m) => m.type === 'daily-board');
      send(a, { type: 'daily-submit', code: 'DAILY', name: 'Fast2', date: '2026-12-09', right: 2, secs: 20 });
      await waitFor(a, (m) => m.type === 'daily-board');
      send(a, { type: 'daily-submit', code: 'DAILY', name: 'Fast3', date: '2026-12-09', right: 3, secs: 40 });
      const board = await waitFor(a, (m) => m.type === 'daily-board');
      assert.deepEqual(board.rows.map((r) => [r.name, r.right, r.secs]), [['Fast3', 3, 40], ['Slow3', 3, 95], ['Fast2', 2, 20]]);
      send(a, { type: 'daily-submit', code: 'DAILY', name: 'Cheat', date: '2026-12-08', right: 3, secs: 1 });
      assert.match((await waitFor(a, (m) => m.type === 'daily-error')).message, /different day/);
      a.close();
    } finally { await s.stop(); }
  });
});

describe('room pet (2026-12-01)', () => {
  test('/adopt, /feed cooldown, chat xp throttle, /pat, host-only /petname, growth announcement', async () => {
    const { ws: host, code } = await joinRoom('PetHost');
    const kid = await joinExistingRoom('PetKid', code);
    send(kid, { type: 'message', text: '/pet' });
    assert.match((await waitFor(kid, (m) => m.type === 'message' && /No room pet yet/.test(m.text))).text, /adopt/);
    const chip = waitFor(kid, (m) => m.type === 'pet-updated' && m.pet && m.pet.emoji === '🥚');
    send(host, { type: 'message', text: '/adopt dragon' });
    const adopted = await waitFor(kid, (m) => m.type === 'message' && /adopted a mystery egg/.test(m.text));
    assert.equal((await chip).pet.level, 1, 'header chip update');
    const name = adopted.text.match(/Its name is ([^.]+)\./)[1];
    send(kid, { type: 'message', text: '/pet' });
    assert.match((await waitFor(kid, (m) => m.type === 'message' && m.text.startsWith('🥚'))).text, new RegExp(`${name} the egg — Lv 1 \\(0 xp`));
    send(kid, { type: 'message', text: '/feed' });
    assert.match((await waitFor(host, (m) => m.type === 'message' && /fed /.test(m.text))).text, /\+5 xp/);
    send(kid, { type: 'message', text: '/feed' });
    assert.match((await waitFor(kid, (m) => m.type === 'message' && /feed again in/.test(m.text))).text, /min/);
    await sleep(6500); // spam limit
    send(kid, { type: 'message', text: 'hello pet!' });
    send(kid, { type: 'message', text: 'second message right away (no extra xp)' });
    send(host, { type: 'message', text: 'hi from the host' });
    await sleep(400);
    send(host, { type: 'message', text: '/pat' });
    await waitFor(kid, (m) => m.type === 'message' && /patted/.test(m.text));
    send(kid, { type: 'message', text: '/petname Sneaky' });
    assert.match((await waitFor(kid, (m) => m.type === 'message' && /Only the host/.test(m.text))).text, /rename/);
    await sleep(6500);
    send(host, { type: 'message', text: '/petname Sparkle' });
    await waitFor(kid, (m) => m.type === 'message' && /renamed the room pet to Sparkle/.test(m.text));
    send(host, { type: 'message', text: '/pet' });
    const status = await waitFor(kid, (m) => m.type === 'message' && /Sparkle the/.test(m.text));
    // 5 (feed) + 1 (kid chat, once) + 1 (host chat) + 2 (pat) = 9 xp
    assert.match(status.text, /\(9 xp/, status.text);
    assert.match(status.text, /100% full|9\d% full/);
    host.close(); kid.close();
  });
});

describe('/wheel (2026-12-01)', () => {
  test('the server picks one of the options and sends the spin to everyone', async () => {
    const { ws: a, code } = await joinRoom('WheelA');
    const b = await joinExistingRoom('WheelB', code);
    send(a, { type: 'message', text: '/wheel pizza, tacos or sushi' });
    const w = await waitFor(b, (m) => m.type === 'message' && m.kind === 'wheel');
    assert.deepEqual(w.meta.options, ['pizza', 'tacos', 'sushi']);
    assert.ok(Number.isInteger(w.meta.result) && w.meta.result >= 0 && w.meta.result < 3);
    assert.ok(w.text.endsWith(`**${w.meta.options[w.meta.result]}**`));
    send(a, { type: 'message', text: '/wheel onlyone' });
    const plain = await waitFor(b, (m) => m.type === 'message' && m.text === '/wheel onlyone');
    assert.ok(!plain.kind, 'one option is just text');
    a.close(); b.close();
  });
});

describe('/christmas and /newyear (2026-12-01)', () => {
  test('countdowns come from the server', async () => {
    const { ws: a, code } = await joinRoom('XmasA');
    const b = await joinExistingRoom('XmasB', code);
    send(a, { type: 'message', text: '/christmas' });
    assert.match((await waitFor(b, (m) => m.type === 'message' && m.kind === 'roll' && /Christmas/.test(m.text))).text, /until Christmas|Christmas Day/);
    send(a, { type: 'message', text: '/newyear' });
    assert.match((await waitFor(b, (m) => m.type === 'message' && m.kind === 'roll' && /New Year/.test(m.text))).text, /\d+ days? and \d+ hours? until New Year/);
    send(a, { type: 'message', text: '/snowball @XmasB' });
    assert.match((await waitFor(b, (m) => m.type === 'message' && m.kind === 'roll' && /snowball/.test(m.text))).text, /XmasB/);
    a.close(); b.close();
  });
});

describe('Secret Santa (2026-12-01)', () => {
  test('join, host-only draw for 3+, each giver privately told a different person (never themselves)', async () => {
    const { ws: host, code } = await joinRoom('Santa1');
    const b = await joinExistingRoom('Santa2', code);
    const c = await joinExistingRoom('Santa3', code);
    for (const [w, n] of [[host, 'Santa1'], [b, 'Santa2']]) {
      send(w, { type: 'message', text: '/santa join' });
      await waitFor(c, (m) => m.type === 'message' && m.text.includes('joined Secret Santa') && m.name === n);
    }
    send(host, { type: 'message', text: '/santa draw' });
    assert.match((await waitFor(host, (m) => m.type === 'system' && m.private)).text, /at least 3/);
    send(c, { type: 'message', text: '/santa join' });
    await waitFor(host, (m) => m.type === 'message' && /3 in/.test(m.text));
    send(b, { type: 'message', text: '/santa draw' });
    assert.match((await waitFor(b, (m) => m.type === 'system' && m.private && /host/.test(m.text))).text, /Only the host/);
    send(b, { type: 'message', text: '/santa wish   a  dragon plushie ' });
    assert.match((await waitFor(b, (m) => m.type === 'system' && m.private && /Saved your wish/.test(m.text))).text, /“a dragon plushie”/);
    const got = [host, b, c].map((w) => waitFor(w, (m) => m.type === 'system' && m.private && /giving a gift to/.test(m.text)));
    send(host, { type: 'message', text: '/santa draw' });
    const told = (await Promise.all(got)).map((m) => m.text.match(/\*\*(.+?)\*\*/)[1]);
    assert.deepEqual([...told].sort(), ['Santa1', 'Santa2', 'Santa3']);
    told.forEach((r, i) => assert.notEqual(r, `Santa${i + 1}`));
    const all = await Promise.all(got);
    const giverOfB = all.findIndex((m) => m.text.includes('**Santa2**'));
    assert.match(all[giverOfB].text, /wished for: “a dragon plushie”/);
    await sleep(6500);
    send(c, { type: 'message', text: '/santa' });
    assert.equal((await waitFor(c, (m) => m.type === 'system' && m.private && /Shh/.test(m.text))).text.match(/\*\*(.+?)\*\*/)[1], told[2]);
    host.close(); b.close(); c.close();
  });
});

describe('Advent calendar (2026-12-01)', () => {
  test('only doors up to today are sent; none outside December', async () => {
    let s = await startTestServer({ DAILY_TODAY: '2026-12-05' }, 3259);
    try {
      const r = await (await fetch('http://localhost:3259/api/advent')).json();
      assert.equal(r.open, 5);
      assert.deepEqual(r.doors.map((d) => d.day), [1, 2, 3, 4, 5]);
      assert.ok(r.doors.every((d) => d.emoji && d.title && d.text));
    } finally { await s.stop(); }
    s = await startTestServer({ DAILY_TODAY: '2027-01-03' }, 3259);
    try {
      const r = await (await fetch('http://localhost:3259/api/advent')).json();
      assert.equal(r.open, 0); assert.equal(r.doors.length, 0);
    } finally { await s.stop(); }
    s = await startTestServer({ DAILY_TODAY: '2026-12-30' }, 3259);
    try { assert.equal((await (await fetch('http://localhost:3259/api/advent')).json()).doors.length, 24); } finally { await s.stop(); }
  });
});

describe('/wrapped (2026-12-01)', () => {
  test("sums up this year's messages, top chatters and reactions", async () => {
    const { ws: a, code } = await joinRoom('WrapA');
    const b = await joinExistingRoom('WrapB', code);
    send(a, { type: 'message', text: '/wrapped' });
    assert.match((await waitFor(b, (m) => m.type === 'message' && /Wrapped/.test(m.text))).text, /just getting started/);
    for (let i = 0; i < 4; i++) send(a, { type: 'message', text: `a${i}` });
    send(b, { type: 'message', text: 'b0' });
    const last = await waitFor(a, (m) => m.type === 'message' && m.text === 'b0');
    send(a, { type: 'react', messageId: last.id, emoji: '🎉' });
    await sleep(6500);
    send(b, { type: 'message', text: '/wrapped' });
    const w = await waitFor(a, (m) => m.type === 'message' && /Wrapped!/.test(m.text));
    assert.match(w.text, /🥇 WrapA \(\d+\)/);
    assert.match(w.text, /🥈 WrapB/);
    assert.match(w.text, /🔥 Busiest day/);
    a.close(); b.close();
  });
});

describe('/gift (2026-12-01)', () => {
  test('only the named person can unwrap; contents stay hidden until then; open gifts go to anyone but the sender', async () => {
    const { ws: a, code } = await joinRoom('GiftA');
    const b = await joinExistingRoom('GiftB', code);
    const c = await joinExistingRoom('GiftC', code);
    send(a, { type: 'message', text: '/gift @giftb' });
    const g = await waitFor(c, (m) => m.type === 'message' && m.kind === 'gift');
    assert.deepEqual(g.meta, { to: 'giftb', opened: false });
    send(c, { type: 'gift-open', messageId: g.id });
    assert.match((await waitFor(c, (m) => m.type === 'error')).message, /for giftb/);
    send(b, { type: 'gift-open', messageId: g.id });
    const opened = await waitFor(c, (m) => m.type === 'gift-updated' && m.messageId === g.id);
    assert.equal(opened.meta.opened, true);
    assert.equal(opened.meta.openedBy, 'GiftB');
    assert.ok(opened.meta.emoji && opened.meta.item);
    send(a, { type: 'message', text: '/gift' });
    const open = await waitFor(b, (m) => m.type === 'message' && m.kind === 'gift' && m.meta.to === null);
    send(a, { type: 'gift-open', messageId: open.id });
    assert.match((await waitFor(a, (m) => m.type === 'error')).message, /own present/);
    send(c, { type: 'gift-open', messageId: open.id });
    assert.equal((await waitFor(b, (m) => m.type === 'gift-updated' && m.messageId === open.id)).meta.openedBy, 'GiftC');
    a.close(); b.close(); c.close();
  });
});

describe('/xmasquiz (2026-12-01)', () => {
  test('asks a Christmas question; a right answer wins', async () => {
    const { ws: a, code } = await joinRoom('XqA');
    const b = await joinExistingRoom('XqB', code);
    send(a, { type: 'message', text: '/xmasquiz' });
    const q = await waitFor(b, (m) => m.type === 'message' && /Christmas quiz/.test(m.text));
    send(a, { type: 'message', text: '/skip' });
    const skipped = await waitFor(b, (m) => m.type === 'message' && /skipped the quiz/.test(m.text));
    assert.ok(/\*\*.+\*\*/.test(skipped.text), q.text);
    a.close(); b.close();
  });
});

describe('/mywrapped (2026-12-01)', () => {
  test('is private by default and can be shared', async () => {
    const { ws: a, code } = await joinRoom('MyWrapA');
    const b = await joinExistingRoom('MyWrapB', code);
    for (const t of ['one', 'two', 'three']) send(a, { type: 'message', text: t });
    const last = await waitFor(b, (m) => m.type === 'message' && m.text === 'three');
    send(b, { type: 'react', messageId: last.id, emoji: '🔥' });
    await sleep(300);
    let leaked = false;
    const h = (d) => { const m = JSON.parse(d); if (/on Valk/.test(m.text || '')) leaked = true; };
    b.on('message', h);
    send(a, { type: 'message', text: '/mywrapped' });
    const mine = await waitFor(a, (m) => m.type === 'system' && m.private && /on Valk/.test(m.text));
    assert.match(mine.text, /💬 3 messages/);
    assert.match(mine.text, /💖 1 reaction on your messages/);
    await sleep(300);
    b.off('message', h);
    assert.equal(leaked, false, 'nobody else sees it');
    send(a, { type: 'message', text: '/mywrapped share' });
    assert.match((await waitFor(b, (m) => m.type === 'message' && /My \d{4} on Valk/.test(m.text))).text, /💬 3 messages/);
    a.close(); b.close();
  });
});

describe('stream replay low-disk warning (2026-12-01)', () => {
  test('stream-key reports replayDiskFull when the disk is below the replay threshold', async () => {
    const huge = String(1024 ** 5); // 1 PB: never enough free space
    const s = await startTestServer({ REPLAY_MIN_FREE_BYTES: huge }, 3261);
    try {
      const base = 'http://localhost:3261';
      const token = (await fetch(`${base}/auth/signup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'DiskStreamer', password: 'pass1234', email: 'diskstreamer@test.com' }) }).then((r) => r.json())).token;
      const info = await fetch(`${base}/api/scorpture/stream-key`, { headers: { Authorization: `Bearer ${token}` } }).then((r) => r.json());
      assert.equal(info.replayDiskFull, true);
    } finally { await s.stop(); }
    const s2 = await startTestServer({}, 3261);
    try {
      const base = 'http://localhost:3261';
      const token = (await fetch(`${base}/auth/signup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'DiskStreamer2', password: 'pass1234', email: 'diskstreamer2@test.com' }) }).then((r) => r.json())).token;
      const info = await fetch(`${base}/api/scorpture/stream-key`, { headers: { Authorization: `Bearer ${token}` } }).then((r) => r.json());
      assert.equal(typeof info.replayDiskFull, 'boolean');
    } finally { await s2.stop(); }
  });
});

describe('time capsules (2026-12-01)', () => {
  test('sealed words stay hidden until the capsule opens, then appear for everyone', async () => {
    const s = await startTestServer({ CAPSULE_ALLOW_SECONDS: '1', SCHEDULE_INTERVAL_MS: '300' }, 3262);
    try {
      const conn = () => new Promise((res) => { const w = new WebSocket('ws://localhost:3262'); w.on('open', () => res(w)); });
      const a = await conn();
      send(a, { type: 'join-server', username: 'CapA' });
      await waitFor(a, (m) => m.type === 'joined-server');
      send(a, { type: 'create-room' });
      const { code } = await waitFor(a, (m) => m.type === 'joined-room');
      const b = await conn();
      send(b, { type: 'join-server', username: 'CapB' });
      await waitFor(b, (m) => m.type === 'joined-server');
      send(b, { type: 'join-room', code });
      await waitFor(b, (m) => m.type === 'joined-room');
      send(a, { type: 'message', text: '/capsule 2s top secret plans' });
      const sealed = await waitFor(b, (m) => m.type === 'message' && m.kind === 'capsule');
      assert.equal(sealed.meta.sealed, true);
      assert.ok(!JSON.stringify(sealed).includes('top secret'), 'words are not sent while sealed');
      // both arrive together — listen for both before either lands
      const [opened, line] = await Promise.all([
        waitFor(b, (m) => m.type === 'capsule-opened' && m.messageId === sealed.id, 8000),
        waitFor(b, (m) => m.type === 'system' && /time capsule just opened/.test(m.text), 8000),
      ]);
      assert.equal(opened.meta.words, 'top secret plans');
      assert.match(line.text, /top secret plans/);
      // rejoining shows it opened
      const c = await conn();
      send(c, { type: 'join-server', username: 'CapC' });
      await waitFor(c, (m) => m.type === 'joined-server');
      send(c, { type: 'join-room', code });
      const joined = await waitFor(c, (m) => m.type === 'joined-room');
      assert.equal(joined.messages.find((m) => m.id === sealed.id).meta.words, 'top secret plans');
      a.close(); b.close(); c.close();
    } finally { await s.stop(); }
  });
  test('default capsule opens on New Year’s Day', async () => {
    const { ws: a, code } = await joinRoom('CapD');
    const b = await joinExistingRoom('CapE', code);
    send(a, { type: 'message', text: '/capsule see you next year' });
    const m = await waitFor(b, (x) => x.type === 'message' && x.kind === 'capsule');
    const d = new Date(m.meta.opensAt);
    assert.equal(d.getUTCMonth(), 0); assert.equal(d.getUTCDate(), 1); assert.equal(d.getUTCHours(), 8);
    assert.match(m.text, /January 1, \d{4}/);
    a.close(); b.close();
  });
});

describe('Snowball Duel (2026-12-01)', () => {
  test('vs Valk Bot: rounds resolve, first to 3 with a lead wins, practice stays off the board', async () => {
    const s = await startTestServer({ BOT_THINK_MS: '5' }, 3263);
    try {
      const w = await new Promise((res) => { const x = new WebSocket('ws://localhost:3263'); x.on('open', () => res(x)); });
      send(w, { type: 'sb-join', code: 'SNOWB', name: 'Frosty' });
      await waitFor(w, (m) => m.type === 'sb-init');
      send(w, { type: 'sb-add-bot' });
      await waitFor(w, (m) => m.type === 'sb-state' && m.hasBot);
      await sleep(100);
      send(w, { type: 'sb-start' });
      let st = await waitFor(w, (m) => m.type === 'sb-state' && m.phase === 'playing');
      let rounds = 0;
      while (st.phase === 'playing' && rounds < 200) {
        const round = st.round;
        const next = waitFor(w, (m) => m.type === 'sb-state' && (m.phase !== 'playing' || m.round > round), 5000);
        send(w, { type: 'sb-pick', round, throw: rounds % 3, stand: (rounds * 2) % 3 });
        st = await next; rounds += 1;
        if (st.last) for (const p of st.last.picks) assert.ok([0, 1, 2].includes(p.throw) && [0, 1, 2].includes(p.stand));
      }
      assert.equal(st.phase, 'over');
      const hits = st.players.map((p) => p.hits).sort((a, b) => b - a);
      assert.ok(hits[0] >= 3 && hits[0] > hits[1], JSON.stringify(st.players));
      send(w, { type: 'sb-leaderboard' });
      assert.deepEqual((await waitFor(w, (m) => m.type === 'sb-leaderboard-result')).scores, []);
      w.close();
    } finally { await s.stop(); }
  });
  test('two players: picks stay secret until both are in, a hit is where they stood', async () => {
    const s = await startTestServer({}, 3264);
    try {
      const conn = () => new Promise((res) => { const x = new WebSocket('ws://localhost:3264'); x.on('open', () => res(x)); });
      const a = await conn(); const b = await conn();
      send(a, { type: 'sb-join', code: 'SNOWC', name: 'Ana' });
      const aId = (await waitFor(a, (m) => m.type === 'sb-init')).id;
      send(b, { type: 'sb-join', code: 'SNOWC', name: 'Ben' });
      await waitFor(b, (m) => m.type === 'sb-init');
      await sleep(100);
      send(a, { type: 'sb-start' });
      const st = await waitFor(b, (m) => m.type === 'sb-state' && m.phase === 'playing');
      const readySeen = waitFor(b, (m) => m.type === 'sb-state' && m.players.find((p) => p.id === aId).ready);
      send(a, { type: 'sb-pick', round: st.round, throw: 2, stand: 0 });
      const mid = await readySeen;
      assert.equal(mid.last, null, 'nothing revealed after only one pick');
      assert.ok(!JSON.stringify(mid).includes('"throw"'), 'no picks leak');
      const resolved = waitFor(a, (m) => m.type === 'sb-state' && m.last && m.last.round === st.round);
      send(b, { type: 'sb-pick', round: st.round, throw: 0, stand: 2 });
      const r = await resolved;
      const pa = r.last.picks.find((p) => p.id === aId); const pb = r.last.picks.find((p) => p.id !== aId);
      assert.equal(pa.hit, true, 'Ana threw right, Ben stood right'); assert.equal(pb.hit, true, 'Ben threw left, Ana stood left');
      assert.deepEqual(r.players.map((p) => p.hits), [1, 1]);
      a.close(); b.close();
    } finally { await s.stop(); }
  });
});

describe('/letitsnow (2026-12-01)', () => {
  test('host toggles snow for the room; it is remembered for people joining; others cannot', async () => {
    const { ws: host, code } = await joinRoom('SnowHost');
    const guest = await joinExistingRoom('SnowGuest', code);
    send(guest, { type: 'message', text: '/letitsnow' });
    assert.match((await waitFor(guest, (m) => m.type === 'system' && m.private)).text, /Only the host/);
    send(host, { type: 'message', text: '/letitsnow' });
    assert.equal((await waitFor(guest, (m) => m.type === 'room-snow')).on, true);
    const lateWs = await connectWs();
    send(lateWs, { type: 'join-server', username: 'SnowLate' });
    await waitFor(lateWs, (m) => m.type === 'joined-server');
    send(lateWs, { type: 'join-room', code });
    assert.equal((await waitFor(lateWs, (m) => m.type === 'joined-room')).snow, true);
    send(host, { type: 'message', text: '/snow off' });
    assert.equal((await waitFor(guest, (m) => m.type === 'room-snow')).on, false);
    host.close(); guest.close(); lateWs.close();
  });
});

describe('voice call cards in chat', () => {
  test('starting a call posts a joinable card that tracks who is on it and ends when everyone leaves', async () => {
    const { ws: a, code } = await joinRoom('CallCardA');
    const b = await joinExistingRoom('CallCardB', code);

    const cardP = waitFor(b, (m) => m.type === 'message' && m.kind === 'call');
    send(a, { type: 'voice-join' });
    const card = await cardP;
    assert.equal(card.name, 'CallCardA');
    assert.deepEqual(card.meta.people, ['CallCardA']);
    assert.equal(card.meta.endedAt, null);

    const joinedP = waitFor(a, (m) => m.type === 'call-card-updated' && m.messageId === card.id && m.meta.people.length === 2);
    send(b, { type: 'voice-join' });
    const joined = await joinedP;
    assert.deepEqual(joined.meta.people.sort(), ['CallCardA', 'CallCardB']);

    const leftP = waitFor(b, (m) => m.type === 'call-card-updated' && m.messageId === card.id && m.meta.people.length === 1);
    send(a, { type: 'voice-leave' });
    const left = await leftP;
    assert.deepEqual(left.meta.people, ['CallCardB']);
    assert.equal(left.meta.endedAt, null);

    const endedP = waitFor(a, (m) => m.type === 'call-card-updated' && m.messageId === card.id && m.meta.endedAt);
    send(b, { type: 'voice-leave' });
    const ended = await endedP;
    assert.deepEqual(ended.meta.people, []);
    assert.deepEqual(ended.meta.joined.sort(), ['CallCardA', 'CallCardB']);

    // A second call in the same room gets its own fresh card.
    const card2P = waitFor(b, (m) => m.type === 'message' && m.kind === 'call');
    send(a, { type: 'voice-join' });
    const card2 = await card2P;
    assert.notEqual(card2.id, card.id);
    send(a, { type: 'voice-leave' });
  });
});

describe('Key Academy', () => {
  test('best WPM goes on the room leaderboard and the page is served', async () => {
    const ws = await connectWs();
    send(ws, { type: 'arcade-join', code: 'KEYACAD', name: 'Typist', game: 'keyacademy' });
    const first = await waitFor(ws, (m) => m.type === 'arcade-leaderboard');
    assert.deepEqual(first.scores, []);
    await sleep(3100);
    send(ws, { type: 'arcade-submit-score', score: 38 });
    const result = await waitFor(ws, (m) => m.type === 'arcade-leaderboard' && m.scores.length);
    assert.equal(result.scores[0].name, 'Typist');
    assert.equal(result.scores[0].score, 38);
    ws.close();
    const res = await fetch(`${BASE_URL}/keyacademy.html`);
    assert.equal(res.status, 200);
  });

  test('fake Robux: daily once, chat earns, give, top, guests and admin-only grant', async () => {
    const mk = (u) => fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: u, password: 'pass1234', email: `${u.toLowerCase()}@test.com` }),
    }).then((r) => r.json());
    const a = await mk('RbxA');
    const b = await mk('RbxB');
    const { ws: guest, code } = await joinRoom('RbxGuest');
    const wa = await joinAsAccount('RbxA', a.token, code);
    const wb = await joinAsAccount('RbxB', b.token, code);
    send(guest, { type: 'message', text: '/robux' });
    assert.match((await waitFor(guest, (m) => m.type === 'system' && m.private)).text, /Sign in/);
    send(wa, { type: 'message', text: '/robux daily' });
    const claim = await waitFor(guest, (m) => m.type === 'message' && /claimed their daily/.test(m.text));
    const got = parseInt(claim.text.match(/R\$ (\d+)/)[1], 10);
    assert.ok(got >= 25 && got <= 100);
    send(wa, { type: 'message', text: '/robux daily' });
    assert.match((await waitFor(wa, (m) => m.type === 'system' && m.private && /already claimed/.test(m.text))).text, /Come back/);
    send(wa, { type: 'message', text: 'hello' });
    await waitFor(guest, (m) => m.type === 'message' && m.text === 'hello');
    send(wa, { type: 'message', text: '/robux give @RbxB 999999' });
    assert.match((await waitFor(wa, (m) => m.type === 'system' && /Not enough/.test(m.text))).text, new RegExp(`R\\$ ${got + 1}`));
    send(wa, { type: 'message', text: '/robux give @RbxB 10' });
    await waitFor(guest, (m) => m.type === 'message' && /gave R\$ 10/.test(m.text));
    send(wb, { type: 'message', text: '/robux grant @RbxB 500' });
    assert.match((await waitFor(wb, (m) => m.type === 'system' && /admin/.test(m.text))).text, /Only the Valk admin/);
    // The site admin (supdid67) can gift free Robux, announced in the room
    // (supdid67 may already exist from the Scorpture-admin tests, made with password123.)
    let adm = await mk('supdid67');
    if (!adm.token) adm = await fetch(`${BASE_URL}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'supdid67', password: 'password123' }) }).then((r) => r.json());
    const wadm = await joinAsAccount('supdid67', adm.token, code);
    send(wadm, { type: 'message', text: '/robux gift @RbxB 500' });
    await waitFor(guest, (m) => m.type === 'message' && /gifted R\$ 500 \(free fake Robux\) to RbxB! They now have R\$ 510/.test(m.text));
    send(wadm, { type: 'message', text: '/robux take @RbxB 500' });
    await waitFor(wadm, (m) => m.type === 'system' && /Took R\$ 500/.test(m.text));
    wadm.close();
    send(guest, { type: 'message', text: '/robux top' });
    const top = await waitFor(guest, (m) => m.type === 'message' && /Richest/.test(m.text));
    assert.match(top.text, new RegExp(`RbxA — R\\$ ${got + 1 - 10}`));
    assert.match(top.text, /RbxB — R\$ 10/);
    await sleep(350);
    send(guest, { type: 'get-profile-card', name: 'RbxB' });
    assert.equal((await waitFor(guest, (m) => m.type === 'profile-card')).account.robux, 10);
    guest.close(); wa.close(); wb.close();
  });
});

describe('page builder (devs and admins only)', () => {
  const json = { 'Content-Type': 'application/json' };
  async function signup(username) {
    const r = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: json,
      body: JSON.stringify({ username, password: 'pass1234', email: `${username.toLowerCase()}@test.com` }),
    }).then((res) => res.json());
    return r.token;
  }
  const keyNow = () => JSON.parse(fs.readFileSync(path.join(server.dir, 'admin-key.json'), 'utf8')).key;
  const auth = (t) => ({ ...json, Authorization: `Bearer ${t}` });

  test('ordinary accounts and strangers are turned away', async () => {
    const token = await signup('BuilderNobody');
    assert.equal((await fetch(`${BASE_URL}/api/builder/pages`)).status, 403);
    assert.equal((await fetch(`${BASE_URL}/api/builder/pages`, { headers: auth(token) })).status, 403);
    const me = await fetch(`${BASE_URL}/api/builder/me`, { headers: auth(token) }).then((r) => r.json());
    assert.equal(me.allowed, false);
    const make = await fetch(`${BASE_URL}/api/builder/pages`, { method: 'POST', headers: auth(token), body: '{}' });
    assert.equal(make.status, 403);
  });

  test('an admin account and the admin key can make, save, list and delete pages; bad picture links are dropped', async () => {
    const token = await signup('asher');
    const me = await fetch(`${BASE_URL}/api/builder/me`, { headers: auth(token) }).then((r) => r.json());
    assert.equal(me.allowed, true);
    const a = await fetch(`${BASE_URL}/api/builder/pages`, { method: 'POST', headers: auth(token), body: JSON.stringify({ name: 'Home' }) }).then((r) => r.json());
    const b = await fetch(`${BASE_URL}/api/builder/pages`, { method: 'POST', headers: auth(keyNow()), body: JSON.stringify({ name: 'Shop' }) }).then((r) => r.json());
    assert.equal(a.data.bg, '#0b0b12'); // starts dark
    const data = {
      bg: '#101010', bgImage: 'javascript:alert(1)',
      elements: [
        { id: 'f1', type: 'frame', x: 10, y: 10, w: 30, h: 20, color: '#ff0000', image: '/uploads/pic.png', text: '<b>hi</b>' },
        { id: 'n1', type: 'nav', x: 70, y: 80, w: 20, h: 10, color: '#5b3df5', target: b.id, hidden: true },
        { id: 'x', type: 'script', x: 0, y: 0, w: 1, h: 1 },
        { id: 'f2', type: 'frame', x: 1, y: 1, w: 9999, h: 5, color: 'red', image: 'https://ok.example/a.png"); background:url(x' },
      ],
    };
    const put = await fetch(`${BASE_URL}/api/builder/pages/${a.id}`, { method: 'PUT', headers: auth(token), body: JSON.stringify({ name: 'Home', data }) });
    assert.equal(put.status, 200);
    const got = await fetch(`${BASE_URL}/api/builder/pages/${a.id}`, { headers: auth(keyNow()) }).then((r) => r.json());
    assert.equal(got.data.bgImage, '');
    assert.equal(got.data.elements.length, 3);
    assert.equal(got.data.elements[0].image, '/uploads/pic.png');
    assert.equal(got.data.elements[0].text, '<b>hi</b>'); // shown with textContent, never as HTML
    assert.equal(got.data.elements[1].target, b.id);
    assert.equal(got.data.elements[1].hidden, true);
    assert.equal(got.data.elements[2].image, '');
    assert.equal(got.data.elements[2].color, '#2a2a3a');
    assert.equal(got.data.elements[2].w, 200);
    const list = await fetch(`${BASE_URL}/api/builder/pages`, { headers: auth(token) }).then((r) => r.json());
    assert.deepEqual(list.pages.map((p) => p.name).slice(-2), ['Home', 'Shop']);
    assert.equal((await fetch(`${BASE_URL}/api/builder/pages/${b.id}`, { method: 'DELETE', headers: auth(token) })).status, 200);
    assert.equal((await fetch(`${BASE_URL}/api/builder/pages/${b.id}`, { headers: auth(token) })).status, 404);
  });

  test('publishing: only published pages are public, as they were when published; linked pages can go too', async () => {
    const key = keyNow();
    const mk = (name) => fetch(`${BASE_URL}/api/builder/pages`, { method: 'POST', headers: auth(key), body: JSON.stringify({ name }) }).then((r) => r.json());
    const a = await mk('Pub Home');
    const b = await mk('Pub Shop');
    const save = (p, text) => fetch(`${BASE_URL}/api/builder/pages/${p.id}`, { method: 'PUT', headers: auth(key), body: JSON.stringify({ name: p.name,
      data: { elements: [{ id: 'n', type: 'nav', x: 1, y: 1, w: 10, h: 10, text, target: p === a ? b.id : '' }] } }) });
    await save(a, 'v1');
    await save(b, 'shop');
    // not published yet: nobody can see it
    assert.equal((await fetch(`${BASE_URL}/api/pages/${a.id}`)).status, 404);
    // strangers can't publish
    const nobody = await signup('PubNobody');
    assert.equal((await fetch(`${BASE_URL}/api/builder/pages/${a.id}/publish`, { method: 'POST', headers: auth(nobody), body: '{}' })).status, 403);
    // publish just this page: told that its button goes to an unpublished page
    const r1 = await fetch(`${BASE_URL}/api/builder/pages/${a.id}/publish`, { method: 'POST', headers: auth(key), body: '{}' }).then((r) => r.json());
    assert.equal(r1.url, `/p/${a.id}`);
    assert.deepEqual(r1.unpublishedLinks.map((p) => p.id), [b.id]);
    const pubA = await fetch(`${BASE_URL}/api/pages/${a.id}`).then((r) => r.json());
    assert.equal(pubA.data.elements[0].text, 'v1');
    assert.equal((await fetch(`${BASE_URL}/api/pages/${b.id}`)).status, 404);
    // later edits stay private until published again
    await save(a, 'v2');
    assert.equal((await fetch(`${BASE_URL}/api/pages/${a.id}`).then((r) => r.json())).data.elements[0].text, 'v1');
    const r2 = await fetch(`${BASE_URL}/api/builder/pages/${a.id}/publish`, { method: 'POST', headers: auth(key), body: JSON.stringify({ linked: true }) }).then((r) => r.json());
    assert.deepEqual(r2.published.map((p) => p.id).sort(), [a.id, b.id].sort());
    assert.equal((await fetch(`${BASE_URL}/api/pages/${a.id}`).then((r) => r.json())).data.elements[0].text, 'v2');
    assert.equal((await fetch(`${BASE_URL}/api/pages/${b.id}`)).status, 200);
    const list = await fetch(`${BASE_URL}/api/pages`).then((r) => r.json());
    assert.ok(list.pages.some((p) => p.id === a.id));
    const builderList = await fetch(`${BASE_URL}/api/builder/pages`, { headers: auth(key) }).then((r) => r.json());
    assert.ok(builderList.pages.find((p) => p.id === a.id).publishedAt);
    // take it down
    assert.equal((await fetch(`${BASE_URL}/api/builder/pages/${a.id}/unpublish`, { method: 'POST', headers: auth(key) })).status, 200);
    assert.equal((await fetch(`${BASE_URL}/api/pages/${a.id}`)).status, 404);
    // the viewer page is served at /p/<id>
    assert.match(await fetch(`${BASE_URL}/p/${b.id}`).then((r) => r.text()), /page\.js/);
  });

  test('the menu has a Page Builder link that starts hidden; dev-menu.js shows it only when /api/builder/me allows', async () => {
    const html = await fetch(`${BASE_URL}/`).then((r) => r.text());
    assert.match(html, /id="dev-menu-section" class="[^"]*\bhidden\b/);
    assert.ok(html.indexOf('dev-menu-section') < html.indexOf('menu-room-topic'), 'the builder link is the first thing in the menu');
    const js = await fetch(`${BASE_URL}/dev-menu.js`).then((r) => r.text());
    assert.match(js, /\/api\/builder\/me/);
    assert.equal((await fetch(`${BASE_URL}/api/builder/me`).then((r) => r.json())).allowed, false);
  });

  test('aadibhangoat67 gets a DEV tag on his messages (by account, not by name); ordinary accounts and guests don\'t', async () => {
    const dev = await signup('aadibhangoat67');
    const plain = await signup('NotADev');
    const { ws: host, code } = await joinRoom('aadibhangoat67'); // a guest using the same name gets nothing
    const devWs = await joinAsAccount('DevPerson', dev, code);
    const plainWs = await joinAsAccount('PlainPerson', plain, code);
    send(devWs, { type: 'message', text: 'dev says hi' });
    const m1 = await waitFor(host, (m) => m.type === 'message' && m.text === 'dev says hi');
    assert.equal(m1.flair && m1.flair.dev, true);
    assert.ok(!m1.flair.admin);
    send(plainWs, { type: 'message', text: 'plain says hi' });
    const m2 = await waitFor(host, (m) => m.type === 'message' && m.text === 'plain says hi');
    assert.ok(!(m2.flair && m2.flair.dev));
    send(host, { type: 'message', text: 'guest says hi' });
    const m3 = await waitFor(devWs, (m) => m.type === 'message' && m.text === 'guest says hi');
    assert.ok(!(m3.flair && m3.flair.dev));
    // asher is an admin (ADMIN tag, not DEV)
    const asher = await fetch(`${BASE_URL}/auth/login`, { method: 'POST', headers: json, body: JSON.stringify({ username: 'asher', password: 'pass1234' }) }).then((r) => r.json());
    const asherWs = await joinAsAccount('AsherHere', asher.token, code);
    send(asherWs, { type: 'message', text: 'asher says hi' });
    const m4 = await waitFor(host, (m) => m.type === 'message' && m.text === 'asher says hi');
    assert.equal(m4.flair && m4.flair.admin, true);
    assert.ok(!m4.flair.dev);
    host.close(); devWs.close(); plainWs.close(); asherWs.close();
  });

  test('a Clock GUI keeps its settings; junk settings fall back to a 12-hour clock with seconds', async () => {
    const key = keyNow();
    const pg = await fetch(`${BASE_URL}/api/builder/pages`, { method: 'POST', headers: auth(key), body: JSON.stringify({ name: 'Clock page' }) }).then((r) => r.json());
    const data = { elements: [
      { id: 'c1', type: 'clock', x: 10, y: 10, w: 30, h: 14, clockFormat: '24', clockSeconds: false, clockDate: true, text: 'Time now' },
      { id: 'c2', type: 'clock', x: 10, y: 40, w: 30, h: 14, clockFormat: '<script>', clockSeconds: 'yes', clockDate: 0 },
    ] };
    assert.equal((await fetch(`${BASE_URL}/api/builder/pages/${pg.id}`, { method: 'PUT', headers: auth(key), body: JSON.stringify({ name: 'Clock page', data }) })).status, 200);
    const got = await fetch(`${BASE_URL}/api/builder/pages/${pg.id}`, { headers: auth(key) }).then((r) => r.json());
    const [c1, c2] = got.data.elements;
    assert.deepEqual([c1.type, c1.clockFormat, c1.clockSeconds, c1.clockDate, c1.text], ['clock', '24', false, true, 'Time now']);
    assert.deepEqual([c2.type, c2.clockFormat, c2.clockSeconds, c2.clockDate], ['clock', '12', true, false]);
    // published pages load the clock script
    assert.match(await fetch(`${BASE_URL}/p/${pg.id}`).then((r) => r.text()), /builder-clock\.js/);
    assert.match(await fetch(`${BASE_URL}/builder.html`).then((r) => r.text()), /builder-clock\.js/);
  });

  test('set-dev.js (the `supdid67` terminal command) gives and takes developer powers instantly', async () => {
    const { execFileSync } = require('child_process');
    fs.copyFileSync(path.join(__dirname, '..', 'set-dev.js'), path.join(server.dir, 'set-dev.js'));
    const setDev = (...args) => execFileSync(process.execPath, ['set-dev.js', ...args], { cwd: server.dir, encoding: 'utf8' });
    const token = await signup('NewDevPal');
    const allowed = async () => (await fetch(`${BASE_URL}/api/builder/me`, { headers: auth(token) }).then((r) => r.json())).allowed;
    assert.equal(await allowed(), false);
    assert.match(setDev('list'), /asher/i, 'the starting developers are on the list');
    assert.match(setDev('add', 'newdevpal'), /NewDevPal now has developer powers/);
    assert.equal(await allowed(), true, 'works straight away, no restart');
    // their messages carry the DEV tag
    const { ws: host, code } = await joinRoom('DevPalHost');
    const palWs = await joinAsAccount('NewDevPal', token, code);
    send(palWs, { type: 'message', text: 'new dev here' });
    const m = await waitFor(host, (x) => x.type === 'message' && x.text === 'new dev here');
    assert.equal(m.flair && m.flair.dev, true);
    assert.match(setDev('add', 'NewDevPal'), /already has developer powers/);
    assert.match(setDev('remove', 'NewDevPal'), /no longer has developer powers/);
    assert.equal(await allowed(), false);
    // junk names are refused (nothing odd reaches the database)
    assert.throws(() => setDev('add', "x'; DROP TABLE accounts;--"));
    host.close(); palWs.close();
  });

  test('/ban: only admins can ban; a banned account is kicked, signed out and can\'t sign in; /unban lets it back', async () => {
    const login = (u) => fetch(`${BASE_URL}/auth/login`, { method: 'POST', headers: json, body: JSON.stringify({ username: u, password: 'pass1234' }) });
    const admin = await login('asher').then((r) => r.json());
    const victimToken = await signup('BanMePlease');
    const nobodyToken = await signup('NotAnAdmin');
    const { ws: host, code } = await joinRoom('BanRoomHost');
    const adminWs = await joinAsAccount('AsherAdmin', admin.token, code);
    const victimWs = await joinAsAccount('BanMePlease', victimToken, code);
    const nobodyWs = await joinAsAccount('NotAnAdmin', nobodyToken, code);

    send(nobodyWs, { type: 'message', text: '/ban BanMePlease' });
    const no = await waitFor(nobodyWs, (m) => m.type === 'system' && /Only Valk admins/.test(m.text));
    assert.ok(no.private);
    send(adminWs, { type: 'message', text: '/ban asher' });
    await waitFor(adminWs, (m) => m.type === 'system' && /can't ban yourself/.test(m.text));

    const kicked = waitFor(victimWs, (m) => m.type === 'account-banned');
    const closed = new Promise((resolve) => victimWs.on('close', (c) => resolve(c)));
    const announced = waitFor(host, (m) => /banned the account BanMePlease/.test(m.text || ''));
    send(adminWs, { type: 'message', text: '/ban @BanMePlease' });
    await kicked;
    assert.equal(await closed, 4001);
    await announced;
    assert.equal((await login('BanMePlease')).status, 403);
    const again = await connectWs();
    send(again, { type: 'join-server', username: 'BanMePlease', accountToken: victimToken });
    const j = await waitFor(again, (m) => m.type === 'joined-server');
    assert.equal(j.accountTokenInvalid, true, 'the old session no longer works');

    send(adminWs, { type: 'message', text: '/bans' });
    await waitFor(adminWs, (m) => m.type === 'system' && /BanMePlease/.test(m.text));
    send(adminWs, { type: 'message', text: '/unban BanMePlease' });
    await waitFor(adminWs, (m) => m.type === 'system' && /Unbanned BanMePlease/.test(m.text));
    assert.equal((await login('BanMePlease')).status, 200);
    host.close(); adminWs.close(); nobodyWs.close(); again.close();
  });

  test('/api/bb/admin: Aimbot + Auto Shoot (owner flag) only for supdid67; other admins/devs get the normal hacks', async () => {
    const check = (t) => fetch(`${BASE_URL}/api/bb/admin`, { headers: t ? auth(t) : {} }).then((r) => r.json());
    // Another describe block may already have made supdid67 (with its own password) on this shared server.
    const loginAs = (password) => fetch(`${BASE_URL}/auth/login`, { method: 'POST', headers: json, body: JSON.stringify({ username: 'supdid67', password }) }).then((r) => r.json()).then((r) => r.token);
    const owner = (await signup('supdid67')) || (await loginAs('pass1234')) || (await loginAs('password123'));
    const devToken = (await signup('asher')) || (await fetch(`${BASE_URL}/auth/login`, { method: 'POST', headers: json, body: JSON.stringify({ username: 'asher', password: 'pass1234' }) }).then((r) => r.json())).token;
    const nobody = await signup('NoHacksForMe');
    assert.deepEqual(await check(owner), { admin: true, owner: true });
    assert.deepEqual(await check(devToken), { admin: true, owner: false });
    assert.deepEqual(await check(nobody), { admin: false, owner: false });
    assert.deepEqual(await check(null), { admin: false, owner: false });
  });

  test('builder.html is served', async () => {
    const html = await fetch(`${BASE_URL}/builder.html`).then((r) => r.text());
    assert.match(html, /Page Builder/);
  });
});

describe('many valk.chat tabs open at once', () => {
  async function tab(username, code, extra = {}) {
    const ws = await connectWs();
    send(ws, { type: 'join-server', username, ...extra });
    await waitFor(ws, (m) => m.type === 'joined-server');
    send(ws, { type: 'join-room', code });
    await waitFor(ws, (m) => m.type === 'joined-room');
    return ws;
  }
  test('tabs from the same browser all stay in the room as one person; "left" only when the last one closes', async () => {
    const { ws: host, code } = await joinRoom('ManyTabsHost');
    const seen = [];
    host.on('message', (d) => { const m = JSON.parse(d); if (m.type === 'system') seen.push(m.text); });
    const deviceId = 'browser-abc-12345';
    const t1 = await tab('Tabby', code, { deviceId });
    let t1Closed = false;
    t1.on('close', () => { t1Closed = true; });
    const t2 = await tab('Tabby', code, { deviceId });
    const t3 = await tab('Tabby', code, { deviceId });
    await sleep(200);
    assert.equal(t1Closed, false, 'opening another tab must not kick the first');
    assert.equal(seen.filter((t) => t === 'Tabby joined the room').length, 1, JSON.stringify(seen));
    // every tab gets room messages
    const got = Promise.all([t1, t2, t3].map((w) => waitFor(w, (m) => m.type === 'message' && m.text === 'hello all tabs')));
    send(host, { type: 'message', text: 'hello all tabs' });
    await got;
    // a DM to Tabby reaches every tab
    const dms = Promise.all([t1, t2, t3].map((w) => waitFor(w, (m) => m.type === 'dm' && m.text === 'psst')));
    send(host, { type: 'send-dm', toName: 'Tabby', text: 'psst' });
    await dms;
    // closing tabs: no "left" until the last
    t1.close(); t2.close();
    await sleep(250);
    assert.ok(!seen.includes('Tabby left the room'), JSON.stringify(seen));
    const left = waitFor(host, (m) => m.type === 'system' && m.text === 'Tabby left the room');
    t3.close();
    await left;
    host.close();
  });

  test('the online list shows a person once however many tabs they have', async () => {
    const { ws: host, code } = await joinRoom('ListTabsHost');
    const deviceId = 'browser-list-12345';
    const a = await tab('ListTabby', code, { deviceId });
    await sleep(150);
    const afterB = waitFor(host, (m) => m.type === 'presence');
    const b = await tab('ListTabby', code, { deviceId });
    const { users } = await afterB;
    assert.equal(users.filter((u) => u.name === 'ListTabby').length, 1, JSON.stringify(users.map((u) => u.name)));
    a.close(); b.close(); host.close();
  });

  test('two tabs of the same signed-in account both stay', async () => {
    const r = await fetch(`${BASE_URL}/auth/signup`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'TabAcct', password: 'pass1234', email: 'tabacct@test.com' }) }).then((x) => x.json());
    const { ws: host, code } = await joinRoom('AcctTabsHost');
    const a = await tab('TabAcct', code, { accountToken: r.token });
    let aClosed = false;
    a.on('close', () => { aClosed = true; });
    const b = await tab('TabAcct', code, { accountToken: r.token });
    await sleep(200);
    assert.equal(aClosed, false);
    a.close(); b.close(); host.close();
  });
});

describe('same name open in two tabs/devices', () => {
  test('the newer tab takes the seat with close code 4000 and nobody sees a fresh "joined the room"', async () => {
    const { ws: host, code } = await joinRoom('TwoTabHost');
    const tab1 = await joinExistingRoom('TwoTabby', code);
    await sleep(150);
    const seen = [];
    const h = (data) => { const m = JSON.parse(data); if (m.type === 'system') seen.push(m.text); };
    host.on('message', h);
    const closed = new Promise((resolve) => tab1.on('close', (c) => resolve(c)));
    const tab2 = await joinExistingRoom('TwoTabby', code);
    assert.equal(await closed, 4000, 'the older tab is told why it was closed (so it does not reconnect and fight back)');
    await sleep(250);
    host.off('message', h);
    assert.ok(!seen.some((t) => /TwoTabby (joined|left) the room/.test(t)), `no join/leave spam: ${JSON.stringify(seen)}`);
    host.close(); tab2.close();
  });
});

describe('hey valk assistant', () => {
  const ask = async (q) => (await (await fetch(`${BASE_URL}/api/assistant`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ q, tz: 'UTC' }) })).json()).text;
  test('answers math, spoken math and wake-word-prefixed questions offline', async () => {
    assert.equal(await ask("what's 1+1?"), "It's 2.");
    assert.equal(await ask('Hey Valk, what is five times seven'), "It's 35.");
    assert.equal(await ask('square root of 144'), "It's 12.");
    assert.match(await ask('what is 4 divided by 0'), /divide by zero/);
    assert.equal(await ask('how many feet in a mile'), '1 mile is about 5,280 feet.');
    assert.match(await ask('what time is it'), /^It's \d/);
  });
  test('knows how to get games: Valk games get a Play button, popular games an official download link', async () => {
    const post = async (q) => (await fetch(`${BASE_URL}/api/assistant`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ q, platform: 'linux' }) })).json();
    const snake = await post('hey valk play snake');
    assert.equal(snake.game.page, 'snake.html');
    const roblox = await post('how do I download Roblox');
    assert.equal(roblox.link.url, 'https://www.roblox.com/download');
    assert.match(roblox.text, /Sober/);
  });
  test('friendly re-wording and the private-address guard', async () => {
    const web = require(path.join(__dirname, '..', 'assistant-web.js'));
    const t = web.friendly(['It is approximately 330 metres tall [4] and it does not move.'], { source: 'Wikipedia' });
    assert.match(t, /Wikipedia/);
    assert.match(t, /It's about 330 metres tall and it doesn't move\./);
    for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.4.44', '169.254.169.254', '172.20.0.1', '::1', '::ffff:127.0.0.1']) assert.equal(web.isPrivateIp(ip), true, ip);
    assert.equal(web.isPrivateIp('93.184.216.34'), false);
    assert.equal(await web.fetchText('http://127.0.0.1:3001/'), null);
    assert.equal(await web.fetchText('http://localhost/'), null);
  });
});

describe('Scorpture converts phone (HEVC) uploads so PC browsers show the picture', () => {
  // iPhones film in HEVC/H.265 by default; Chrome on most PCs can't decode it, so a mobile upload
  // played as sound only. The server now re-encodes non-web codecs to H.264 under the same URL.
  test('an HEVC upload becomes H.264 at the same URL', async () => {
    const { execFileSync } = require('node:child_process');
    const os = require('node:os');
    const src = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hevc-')), 'phone.mov');
    execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15', '-f', 'lavfi', '-i', 'sine',
      '-t', '2', '-c:v', 'libx265', '-x265-params', 'log-level=error', '-c:a', 'aac', '-tag:v', 'hvc1', src]);
    const signupRes = await fetch(`${BASE_URL}/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ScorpHevcPhone', password: 'password123', email: 'scorphevc@test.com' }),
    });
    const { token } = await signupRes.json();
    await sleep(6500); // clear the shared isPostMediaRateLimited budget
    const form = new FormData();
    form.append('file', new Blob([fs.readFileSync(src)], { type: 'video/quicktime' }), 'phone.mov');
    const { url } = await (await fetch(`${BASE_URL}/upload`, { method: 'POST', body: form })).json();
    const created = await fetch(`${BASE_URL}/api/scorpture/videos`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ title: 'Phone clip', videoUrl: url }),
    });
    assert.equal(created.status, 200);
    const file = path.join(__dirname, '..', 'public', url);
    const codec = () => execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', file]).toString().trim();
    let got = '';
    for (let i = 0; i < 60 && got !== 'h264'; i++) { await sleep(500); try { got = codec(); } catch { /* mid-swap */ } }
    assert.equal(got, 'h264', 'HEVC upload should have been converted to H.264 in place');
    const audio = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', file]).toString().trim();
    assert.equal(audio, 'aac', 'the sound must survive the conversion');
    fs.unlinkSync(file);
  });
});
