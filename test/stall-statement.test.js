// A freeze waiting on the database used to say only "pread64 of techteamup.db", never which of the
// app's statements ran, so one the profiles missed could not be named. Now the freeze record names
// the statement the app's thread was in. This holds the thread in one slow statement for over a
// second and checks the record, and that tracking leaves every way of running a statement working.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Database from 'better-sqlite3';
import { createStallWatch, createWaitSampler } from '../src/stall.js';

const LINUX = fs.existsSync(`/proc/self/task/${process.pid}/syscall`);
const SLOW = 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ?) SELECT COUNT(*) AS n FROM c';

test('a freeze names the database statement the app was in', { skip: !LINUX && 'needs /proc' }, async (t) => {
  const sampler = createWaitSampler({ Database, afterMs: 300, everyMs: 50 });
  assert.ok(sampler, 'the sampler runs on Linux');
  await sampler.ready;
  const recorded = [];
  const stalls = createStallWatch({ record: (e) => recorded.push(e), sampler, thresholdMs: 700, everyMs: 100 });
  stalls.start();
  t.after(() => stalls.stop());
  const db = new Database(':memory:');
  t.after(() => db.close());
  const slow = db.prepare(SLOW);
  // Long enough to hold the thread well past the threshold on a busy host.
  let n = 2_000_000;
  for (let ms = 0; ms < 1500 && n < 200_000_000; n *= 2) {
    const t0 = performance.now();
    slow.get(n);
    ms = performance.now() - t0;
    if (ms >= 1500) break;
  }
  await new Promise((r) => setTimeout(r, 300));
  const freeze = recorded.find((e) => e.kind === 'stall' && e.detail?.statements);
  assert.ok(freeze, `a freeze with its statement was recorded: ${JSON.stringify(recorded.map((e) => e.detail))}`);
  assert.match(freeze.detail.statements[0].sql, /WITH RECURSIVE c\(x\)/);
  assert.ok(freeze.detail.statements[0].samples >= 2);
});

test('tracking statements leaves results, iterators, transactions and pragmas unchanged', { skip: !LINUX && 'needs /proc' }, async () => {
  const sampler = createWaitSampler({ Database });
  await sampler.ready;
  try {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
    const ins = db.prepare('INSERT INTO t (v) VALUES (?)');
    db.transaction(() => { for (const v of ['a', 'b', 'c']) ins.run(v); })();
    assert.equal(ins.run('d').changes, 1);
    assert.deepEqual(db.prepare('SELECT v FROM t ORDER BY id').pluck().all(), ['a', 'b', 'c', 'd']);
    assert.equal(db.prepare('SELECT v FROM t WHERE id = ?').get(2).v, 'b');
    const seen = [];
    for (const r of db.prepare('SELECT v FROM t ORDER BY id').iterate()) {
      seen.push(r.v);
      if (seen.length === 2) break; // an early stop closes the statement, as before
    }
    assert.deepEqual(seen, ['a', 'b']);
    assert.deepEqual([...db.prepare('SELECT id FROM t WHERE id > ?').pluck().iterate(2)], [3, 4]);
    assert.equal(db.pragma('user_version', { simple: true }), 0);
    assert.throws(() => db.transaction(() => { ins.run('e'); throw new Error('no'); })(), /no/);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM t').get().n, 4);
    db.close();
  } finally {
    await sampler.close();
  }
});
