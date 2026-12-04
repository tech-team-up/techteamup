// A process that opens the app's database the way the server does and commits like it:
// small commits a few ms apart, then a burst. Run under strace by test/walsync.test.js.
// usage: node walsync-commits.js <db file> <app|plain|ram> [ram folder]
import fs from 'node:fs';
import { openDb } from '../../src/db.js';
import { prepareRamDb } from '../../src/ramdb.js';
import { createWalSync } from '../../src/walsync.js';

const [file, mode, ramDir] = process.argv.slice(2);
const durable = mode === 'ram' ? prepareRamDb({ dbPath: file, ramDir, log: {} }).durable : null;
const db = openDb(file);
const sync = mode === 'plain' ? null : createWalSync({ db, durable, log: { error: (m) => console.error(m) } });
db.exec('CREATE TABLE IF NOT EXISTS walsync_rows (id INTEGER PRIMARY KEY, v TEXT)');
const ins = db.prepare('INSERT INTO walsync_rows (v) VALUES (?)');
const row = 'x'.repeat(3000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await sleep(300);
const t0 = Date.now() / 1000;
for (let i = 0; i < 30; i++) {
  ins.run(row);
  await sleep(15);
}
for (let i = 0; i < 1300; i++) ins.run(row);
await sleep(800);
const t1 = Date.now() / 1000;
const stats = sync ? await sync.stats() : null;
const sync_ = db.pragma('synchronous', { simple: true });
console.log(JSON.stringify({ tid: process.pid, t0, t1, stats, synchronous: sync_, live: fs.realpathSync(file), durable }));
await sync?.stop();
db.close();
