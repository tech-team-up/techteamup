// A process that opens the app's database the way the server does with DB_RAM_DIR, then takes it through
// several WAL restarts, timing each commit made while the durable copy is being brought up to date. Run by
// test/ramdb.test.js with the durable copy's disk made slow, to see whether the app's thread ever waits for it.
// usage: node walsync-slowdisk.js <db file> <ram folder> <WAL restarts to go through>
import { openDb } from '../../src/db.js';
import { prepareRamDb } from '../../src/ramdb.js';
import { createWalSync } from '../../src/walsync.js';

const [file, ramDir, restarts] = process.argv.slice(2);
const { durable } = prepareRamDb({ dbPath: file, ramDir, log: {} });
const db = openDb(file);
db.exec('CREATE TABLE r (id INTEGER PRIMARY KEY, v TEXT)');
const sync = createWalSync({ db, durable, syncMs: 20, checkpointPages: 40, log: { error: (m) => console.error(m) } });
const put = db.prepare('INSERT INTO r (id, v) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET v = excluded.v');
let worst = 0;
let commits = 0;
for (let k = 0; k < Number(restarts); k++) {
  // The first of these starts the WAL again; the rest are made while the last one is folded in.
  for (let i = 0; i < 60; i++) {
    const t0 = performance.now();
    put.run(commits % 200, 'x'.repeat(3000));
    worst = Math.max(worst, performance.now() - t0);
    commits++;
    await new Promise((r) => setTimeout(r, 25));
  }
  // Nothing new for three passes: all of the WAL is copied back, so the next commit starts it again.
  for (let i = 0; i < 3; i++) await sync.stats();
}
const { generations } = await sync.stats();
console.log(JSON.stringify({ worst: Math.round(worst), commits, generations }));
await sync.stop();
db.close();
