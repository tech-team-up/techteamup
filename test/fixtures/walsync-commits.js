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
// With the worker, each step waits on the worker itself, not on the clock: a fixed wait gave it a
// set time for its rounds, and on a busy host (strace on every call, the full suite beside it) it
// sometimes got only one round in it ("worker synced 1 times"). stats() answers after one more round.
if (sync) await sync.stats(); // the small commits are durable: the worker has synced them
for (let i = 0; i < 1300; i++) ins.run(row);
let stats = null;
if (sync) {
  // The burst is past the checkpoint point: the worker syncs it and checkpoints.
  const end = Date.now() + 60_000;
  while (!stats?.checkpoints && Date.now() < end) {
    stats = await sync.stats();
    if (!stats?.checkpoints) await sleep(50);
  }
} else await sleep(800); // no worker: the commits themselves checkpointed, on the app's thread
const t1 = Date.now() / 1000;
const sync_ = db.pragma('synchronous', { simple: true });
console.log(JSON.stringify({ tid: process.pid, t0, t1, stats, synchronous: sync_, live: fs.realpathSync(file), durable }));
await sync?.stop();
db.close();
