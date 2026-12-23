// For an owner nobody else can help: lost their phone and spare codes, or their password was set from an
// emailed link. Run on the server, by someone who has checked it really is them:
//   npm run --silent second-step-reset -- --email you@example.com
// They are signed out everywhere, then sign in and set the second sign-in step up again. It never changes a password.
// The database is the one the install runs on: DB_PATH, else the one its app.env names, else data/techteamup.db.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.js';
import { blockWithCode } from '../src/secondstep.js';

const i = process.argv.indexOf('--email');
const email = i > 0 ? process.argv[i + 1] : '';
if (!email) {
  console.error('Usage: npm run --silent second-step-reset -- --email you@example.com');
  process.exit(2);
}
function installDb() {
  const appDir = path.resolve(import.meta.dirname, '..');
  const name = path.basename(path.dirname(appDir));
  if (path.basename(appDir) !== 'app' || !name) return '';
  try {
    const text = fs.readFileSync(path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), name, 'app.env'), 'utf8');
    const line = text.split(/\r?\n/).reverse().find((l) => l.startsWith('DB_PATH='));
    return line ? line.slice('DB_PATH='.length).trim().replace(/^(["'])(.*)\1$/, '$2') : '';
  } catch {
    return '';
  }
}
const file = process.env.DB_PATH || installDb() || path.resolve(import.meta.dirname, '../data/techteamup.db');
// A wrong path would make a new, empty database and look like it worked.
if (!fs.existsSync(file)) {
  console.error(`No database at ${file}. Give its path as DB_PATH.`);
  process.exit(1);
}
const db = openDb(file);
const user = db.prepare('SELECT id FROM users WHERE lower(email) = lower(?)').get(email);
if (!user) {
  console.error(`Nobody here signs in as ${email}.`);
  process.exit(1);
}
const code = db.transaction(() => {
  for (const t of ['second_steps', 'second_step_spares', 'second_step_blocks']) db.prepare(`DELETE FROM ${t} WHERE user_id = ?`).run(user.id);
  db.prepare('DELETE FROM second_step_sessions WHERE token_hash IN (SELECT token_hash FROM sessions WHERE user_id = ?)').run(user.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id); // a lost phone still signed in could set it up again
  return blockWithCode(db, user.id);
})();
db.close();
console.log(`Done. ${email} is signed out everywhere and can set up the second sign-in step again after signing in, with this code (24 hours, once): ${code}`);
