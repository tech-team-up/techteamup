// The app's thread must not wait on the disk for its database writes. One small
// commit sat 1.5 s in the kernel (pwrite64 of the WAL, waiting on the ext4 journal) while the host's
// disk was busy, freezing every page. With the defaults the app's thread ran every WAL
// checkpoint itself (better-sqlite3 commits at synchronous NORMAL, so a commit was durable only after
// the next checkpoint); now a worker thread checkpoints and syncs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.js';
import { createWalSync, walBacklog, CHECKPOINT_PAGES } from '../src/walsync.js';

const fixture = new URL('./fixtures/walsync-commits.js', import.meta.url).pathname;
const hasStrace = (() => {
  try {
    execFileSync('strace', ['-V'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

// Runs the fixture under strace and counts disk syncs (fsync/fdatasync) per thread while it commits
// (creating a new database file and the final close sync on the app's thread, as they always have).
function traced(mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-walsync-'));
  const trace = path.join(dir, 'trace.txt');
  const out = spawnSync('strace', ['-f', '-qq', '-ttt', '-e', 'trace=fsync,fdatasync', '-o', trace, process.execPath, fixture, path.join(dir, 'app.db'), mode], { encoding: 'utf8', timeout: 60000 });
  assert.equal(out.status, 0, out.stderr);
  const result = JSON.parse(out.stdout.trim().split('\n').pop());
  const byThread = {};
  for (const line of fs.readFileSync(trace, 'utf8').split('\n')) {
    const m = line.match(/^(\d+)\s+([\d.]+)\s+(fsync|fdatasync)\(/);
    if (m && Number(m[2]) >= result.t0 && Number(m[2]) <= result.t1) byThread[m[1]] = (byThread[m[1]] || 0) + 1;
  }
  const leftovers = fs.readdirSync(dir).filter((f) => f.startsWith('app.db-'));
  fs.rmSync(dir, { recursive: true, force: true });
  const main = byThread[String(result.tid)] || 0;
  const others = Object.entries(byThread).filter(([tid]) => tid !== String(result.tid)).reduce((n, [, c]) => n + c, 0);
  return { ...result, main, others, leftovers };
}

test('commits do not sync on the app thread; a worker makes them durable and checkpoints', { skip: !hasStrace && 'strace not installed' }, () => {
  const r = traced('app');
  // 1,330 commits and at least one checkpoint. The app's thread may at most sync the WAL header when
  // the WAL starts again after a checkpoint: never a checkpoint's syncs.
  assert.ok(r.main <= r.stats.checkpoints, `app thread synced ${r.main} times`);
  assert.ok(r.others >= 2, `worker synced ${r.others} times`);
  assert.equal(r.synchronous, 1, 'app connection commits with synchronous NORMAL');
  assert.ok(r.stats.syncs >= 2, 'the worker synced the WAL as commits came in');
  assert.ok(r.stats.checkpoints >= 1, 'the worker checkpointed the WAL');
  assert.deepEqual(r.leftovers, [], 'closing removes the WAL and its index as before');
});

test('the old way checkpointed and synced on the app thread, and no other thread synced at all', { skip: !hasStrace && 'strace not installed' }, () => {
  const r = traced('plain');
  // better-sqlite3's WAL default is synchronous NORMAL: no sync per commit, but every checkpoint (and
  // the WAL restart after it) synced on the app's thread, and nothing else made commits durable.
  assert.ok(r.main >= 6, `plain defaults: ${r.main} syncs on the app thread`);
  assert.equal(r.others, 0);
});

test('the commit made last is durable once the worker has looked', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-walsync-'));
  const file = path.join(dir, 'app.db');
  const db = openDb(file);
  const sync = createWalSync({ db, log: { error() {} } });
  try {
    db.exec('CREATE TABLE t (v TEXT)');
    const before = await sync.stats();
    db.prepare('INSERT INTO t VALUES (?)').run('one');
    const after = await sync.stats();
    assert.ok(after.syncs > before.syncs, 'a new commit is synced');
    // Nothing new: no further sync.
    const again = await sync.stats();
    assert.equal(again.syncs, after.syncs);
    assert.equal(db.pragma('wal_autocheckpoint', { simple: true }), 0, 'the app connection never checkpoints itself');
  } finally {
    await sync.stop();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a database in memory is left alone', async () => {
  const db = openDb(':memory:');
  const sync = createWalSync({ db });
  assert.equal(sync.active, false);
  assert.equal(db.pragma('synchronous', { simple: true }), 2);
  await sync.stop();
  db.close();
});

test('pages waiting for a checkpoint are read from the WAL index', () => {
  const b = Buffer.alloc(136);
  b.writeUInt32LE(1500, 16);
  b.writeUInt32LE(400, 96);
  assert.equal(walBacklog(b, true), 1100);
  b.writeUInt32LE(1500, 96);
  assert.equal(walBacklog(b, true), 0);
  assert.equal(walBacklog(Buffer.alloc(10), true), 0);
  assert.ok(CHECKPOINT_PAGES === 1000);
});
