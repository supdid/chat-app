// One-off admin tool: make a signed-in account the owner (host) of a room.
//   node set-room-host.js <ROOMCODE> <username>
// Run it in the app folder (it opens valk.db next to this file). The change takes effect
// immediately — the server reads a room's host from the database on every check.
const path = require('path');
const Database = require('better-sqlite3');

const [code, username] = process.argv.slice(2);
if (!code || !username) {
  console.error('Usage: node set-room-host.js <ROOMCODE> <username>');
  process.exit(1);
}
const db = new Database(path.join(__dirname, 'valk.db'));
const room = db.prepare('SELECT code, host_name FROM rooms WHERE code = ? COLLATE NOCASE').get(code);
if (!room) { console.error(`No room with code ${code}`); process.exit(1); }
const acct = db.prepare('SELECT id, username FROM accounts WHERE username = ? COLLATE NOCASE').get(username);
if (!acct) { console.error(`No account named ${username}`); process.exit(1); }
db.prepare('UPDATE rooms SET host_name = ?, host_account_id = ? WHERE code = ?').run(acct.username, acct.id, room.code);
// If they were a co-host, they don't need to be any more.
try { db.prepare('DELETE FROM room_cohosts WHERE room_code = ? AND account_id = ?').run(room.code, acct.id); } catch {}
console.log(`Room ${room.code}: owner changed from "${room.host_name || '(none)'}" to "${acct.username}"`);
