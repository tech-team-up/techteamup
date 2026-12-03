// Nightly online backup of the app database; keeps the newest 14. The database only: never the
// encryption key beside it (encryption.key), so a backup that goes astray can't open the connected
// services' keys sealed in it. Keep a copy of the key somewhere else (https://techteamup.com/docs/updating/#backups). Backups are
// readable by this user only.
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.umask(0o077);
const src = process.env.DB_PATH || path.resolve(import.meta.dirname, '..', 'data', 'techteamup.db');
const dir = process.env.BACKUP_DIR || path.join(os.homedir(), 'backups', 'techteamup');
const keep = 14;

fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
fs.chmodSync(dir, 0o700);
const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '');
const dest = path.join(dir, `techteamup-${stamp}.db`);
const db = new Database(src, { readonly: true, fileMustExist: true });
await db.backup(dest);
db.close();
fs.chmodSync(dest, 0o600);
const old = fs.readdirSync(dir).filter((f) => /^techteamup-\d{14}\.db$/.test(f)).sort().reverse().slice(keep);
for (const f of old) fs.unlinkSync(path.join(dir, f));
console.log(`backup written: ${dest} (${old.length} old removed)`);
