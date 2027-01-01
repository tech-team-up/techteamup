// One life of an app with its database in memory, stopped the way the server stops (src/server.js, shutdown).
// usage: node walsync-restart.js <db file> <ram folder> <JSON: { rows, first, late, hold, crash, tellMs }>
//   first: rows written before the copier runs; rows: after; late: commits tried all through the stop;
//   crash: 'app' or 'copier' is killed outright instead; hold: run on for this many ms, committing.
// Prints one JSON line: what the copier did, how long the stop took, what was logged, and a sum of every row.
import fs from 'node:fs';
import { openDb } from '../../src/db.js';
import { prepareRamDb } from '../../src/ramdb.js';
import { createWalSync } from '../../src/walsync.js';

const [file, ramDir, opts] = process.argv.slice(2);
const o = JSON.parse(opts || '{}');
const lines = [];
const log = { log: (m) => lines.push(`log ${m}`), error: (m) => lines.push(`error ${m}`) };
const { durable } = prepareRamDb({ dbPath: file, ramDir, log: {} });
const db = openDb(file, { checkpoints: false });
db.exec('CREATE TABLE IF NOT EXISTS r (id INTEGER PRIMARY KEY, v BLOB)');
const put = db.prepare('INSERT INTO r (v) VALUES (randomblob(?))');
for (let i = 0; i < (o.first || 0); i++) put.run(3900);
const sync = createWalSync({ db, durable, log, ...(o.tellMs ? { tellMs: o.tellMs } : {}) });
const pid = sync.worker().pid;
if (o.say) console.log(JSON.stringify({ pid, durable }));
const stats = o.nowait ? null : await sync.stats();
const copy = sync.copy();
for (let i = 0; i < (o.rows || 0); i++) put.run(3900);
const until = Date.now() + (o.hold || 0);
while (Date.now() < until) {
  put.run(500);
  await new Promise((r) => setTimeout(r, 20));
}
const report = (ms) => {
  const sum = db.prepare('SELECT COUNT(*) n, SUM(id) ids, hex(MAX(v)) v FROM r').get();
  fs.writeSync(1, `${JSON.stringify({ stats, copy, stopMs: ms, lines, sum, durable, pid })}\n`);
};
if (o.crash === 'copier') process.kill(pid, 'SIGKILL');
if (o.crash) {
  put.run(100);
  report(0);
  process.kill(process.pid, 'SIGKILL');
}
if (o.late) setInterval(() => put.run(100), 0);
const t0 = Date.now();
sync.stop().finally(() => {
  report(Date.now() - t0);
  process.exit(0);
});
