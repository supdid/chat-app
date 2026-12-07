// Developer powers for valk.chat accounts (Page Builder, Fight for Glory admin hacks, DEV tag).
//   node set-dev.js add <username>      give developer powers
//   node set-dev.js remove <username>   take them away
//   node set-dev.js list                who has them
// Run it in the app folder (it opens valk.db next to this file). Takes effect immediately: the
// server checks the site_devs table every time. The owner's computer runs it on the server through
// the `supdid67` terminal command.
const path = require('path');
const Database = require('better-sqlite3');

const [cmd, name] = process.argv.slice(2);
const db = new Database(path.join(__dirname, 'valk.db'));
const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'site_devs'").get();
if (!hasTable) {
  console.error('This copy of Valk is too old for developer lists — deploy the latest version first (valk-deploy).');
  process.exit(1);
}
const list = () => db.prepare('SELECT username, added_at FROM site_devs ORDER BY username COLLATE NOCASE').all();
const showList = () => {
  const rows = list();
  console.log(rows.length ? `Developers (${rows.length}):` : 'Nobody has developer powers yet (the owner supdid67 always does).');
  for (const r of rows) console.log(`  - ${r.username}`);
};

if (cmd === 'list' || !cmd) { showList(); process.exit(0); }
if (!name || !/^[a-zA-Z0-9_]{3,20}$/.test(name)) {
  console.error('Give a valk.chat username (3-20 letters, numbers or _).');
  process.exit(1);
}
const acct = db.prepare('SELECT username FROM accounts WHERE username = ? COLLATE NOCASE').get(name);
if (cmd === 'add') {
  if (name.toLowerCase() === 'supdid67') { console.log('supdid67 is the owner — it already has every power.'); process.exit(0); }
  const real = acct ? acct.username : name;
  const r = db.prepare('INSERT OR IGNORE INTO site_devs (username, added_at) VALUES (?, ?)').run(real, Date.now());
  if (!r.changes) console.log(`${real} already has developer powers.`);
  else console.log(`✅ ${real} now has developer powers (Page Builder, Fight for Glory hacks, DEV tag).`);
  if (!acct) console.log(`   (No valk.chat account called "${name}" yet — it'll work as soon as one signs up with that name.)`);
} else if (cmd === 'remove') {
  const r = db.prepare('DELETE FROM site_devs WHERE username = ?').run(name);
  console.log(r.changes ? `❌ ${name} no longer has developer powers.` : `${name} didn't have developer powers.`);
} else {
  console.error('Use: add <username> | remove <username> | list');
  process.exit(1);
}
