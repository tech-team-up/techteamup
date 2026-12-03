// Sets (or resets) the owner account. The password is read from standard input only,
// never from the command line, and is never printed or logged:
//   printf %s "$PASSWORD" | npm run --silent set-owner -- --email you@example.com
// Setting a new password signs out the owner's devices. Everyone else keeps their login.
// It sets the owner in the database the install runs on: DB_PATH when given, else the one a script
// install names in its env file, else data/techteamup.db in a checkout.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.js';
import { setOwner } from '../src/auth.js';

const args = process.argv.slice(2);
const i = args.indexOf('--email');
const email = i >= 0 ? args[i + 1] : '';
if (!email) {
  console.error('Usage: printf %s "$PASSWORD" | npm run --silent set-owner -- --email you@example.com');
  process.exit(2);
}
if (process.stdin.isTTY) {
  console.error('Pipe the password in on standard input (it is never taken from the command line).');
  process.exit(2);
}
let pw = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) pw += chunk;
pw = pw.replace(/\r?\n$/, ''); // a trailing newline from echo is not part of the password
// A script install keeps the code in <data home>/<name>/app and its settings in <config home>/<name>/app.env,
// whose DB_PATH is the database the running app opens. Without this a reset from the app's folder made a
// new, empty database in app/data and the real owner's password never changed.
function scriptInstallDb() {
  const appDir = path.resolve(import.meta.dirname, '..');
  const name = path.basename(path.dirname(appDir));
  if (path.basename(appDir) !== 'app' || !name) return '';
  const envFile = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), name, 'app.env');
  let text;
  try { text = fs.readFileSync(envFile, 'utf8'); } catch { return ''; }
  if (!text.includes('# Made by the TechTeamUp install script.')) return '';
  const line = text.split(/\r?\n/).reverse().find((l) => l.startsWith('DB_PATH='));
  const value = line ? line.slice('DB_PATH='.length).trim().replace(/^(["'])(.*)\1$/, '$2') : '';
  return value || path.join(path.dirname(appDir), 'data', 'techteamup.db');
}
const dbPath = process.env.DB_PATH || scriptInstallDb() || path.resolve(import.meta.dirname, '..', 'data', 'techteamup.db');
const db = openDb(dbPath);
try {
  await setOwner(db, email, pw);
  console.log(`Owner set: ${email.trim().toLowerCase()}. Your devices are signed out; sign in again.`);
  console.log(`Database: ${dbPath}`);
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  db.close();
}
