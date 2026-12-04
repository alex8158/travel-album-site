// Run from server/ (uses its better-sqlite3 and bcrypt): node admin-password.js check | reset
// check: says whether `admin` still has the former built-in default password (never prints passwords or hashes).
// reset: asks for a new password twice (input hidden) and stores its bcrypt hash for `admin`. Stop the service first.
const path = require('path');
const fs = require('fs');
// Load the modules from server/node_modules (the current directory), wherever this file itself is stored.
const fromServer = require('module').createRequire(path.join(process.cwd(), 'package.json'));
let Database, bcrypt;
try { Database = fromServer('better-sqlite3'); bcrypt = fromServer('bcrypt'); } catch (e) {
  console.error(`cannot load better-sqlite3 / bcrypt from ${process.cwd()}/node_modules: run this in server/ after "npm ci" (${e.code || e.message})`);
  process.exit(2);
}
const DB = path.join(process.cwd(), 'data', 'travel-album.db');
if (!fs.existsSync(DB)) { console.error(`database not found: ${DB} (run this in server/)`); process.exit(2); }
const mode = process.argv[2];
const db = new Database(DB);
const row = db.prepare("SELECT id, role, status, password_hash FROM users WHERE username = 'admin'").get();
if (!row) { console.error('no user named admin in this database'); process.exit(2); }
console.log(`admin: role=${row.role} status=${row.status}`);
if (mode === 'check') {
  const src = fs.readFileSync(path.join(process.cwd(), 'src', 'services', 'userService.ts'), 'utf8');
  const m = src.match(/HISTORICAL_DEFAULT_ADMIN_PASSWORD = '([^']+)'/);
  if (!m) { console.error('former default not found in src/services/userService.ts'); process.exit(2); }
  console.log(bcrypt.compareSync(m[1], row.password_hash)
    ? 'admin STILL uses the former built-in default password: log in with it (see the runbook) and change it now'
    : 'admin does NOT use the former default: the password was changed at some point; use "reset" if it is forgotten');
} else if (mode === 'reset') {
  const ask = (q) => new Promise((resolve) => {
    process.stdout.write(q); let s = '';
    process.stdin.setRawMode(true); process.stdin.resume(); process.stdin.setEncoding('utf8');
    const on = (chunk) => {
      for (const c of chunk) { // a paste arrives as one chunk: handle it character by character
        if (c === '\r' || c === '\n') { process.stdin.setRawMode(false); process.stdin.pause(); process.stdin.off('data', on); process.stdout.write('\n'); resolve(s); return; }
        if (c === '\u0003') process.exit(130);
        if (c === '\u007f') s = s.slice(0, -1); else s += c;
      }
    };
    process.stdin.on('data', on);
  });
  (async () => {
    const a = await ask('new admin password (min 6, hidden): ');
    const b = await ask('repeat: ');
    if (a !== b) { console.error('passwords differ, nothing changed'); process.exit(1); }
    if (a.length < 6) { console.error('too short, nothing changed'); process.exit(1); }
    const info = db.prepare("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?").run(bcrypt.hashSync(a, 12), new Date().toISOString(), row.id);
    console.log(info.changes === 1 ? 'admin password updated; start the service and log in with it' : 'nothing changed');
  })();
} else {
  console.error('usage: node admin-password.js check | reset'); process.exit(2);
}
