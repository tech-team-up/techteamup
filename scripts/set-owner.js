// Sets (or resets) the owner account. The password is read from standard input only,
// never from the command line, and is never printed or logged:
//   printf %s "$PASSWORD" | npm run --silent set-owner -- --email you@example.com
// Setting a new password signs out the owner's devices. Everyone else keeps their login.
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
const db = openDb(process.env.DB_PATH || path.resolve(import.meta.dirname, '..', 'data', 'techteamup.db'));
try {
  await setOwner(db, email, pw);
  console.log(`Owner set: ${email.trim().toLowerCase()}. Your devices are signed out; sign in again.`);
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  db.close();
}
