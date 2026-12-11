// The app's writes to the WAL waited on disk reads. A WAL frame is a page plus a
// 24-byte header, so every frame write covers part of a 4 KB filesystem block, and when the WAL started
// again after a checkpoint it wrote over blocks the host had since dropped from its cache: the kernel
// read each one from disk before the write could go ahead, on the app's thread. With journal_size_limit
// 0 the WAL is cut back at each start, and writes append to fresh space that needs no read.
//
// This fills a WAL, checkpoints it fully (as the WAL worker does), drops the files from the host's
// cache, then times small writes and counts the bytes the process had to fetch from disk meanwhile
// (read_bytes in /proc/self/io, Linux only).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { openDb } from '../src/db.js';

const LINUX = fs.existsSync('/proc/self/io');
const readBytes = () => Number(/read_bytes: ([0-9]+)/.exec(fs.readFileSync('/proc/self/io', 'utf8'))[1]);
// Flush the files and drop them from the host's cache (what memory pressure does), as their owner.
const evict = (...files) => execFileSync('python3', ['-c', `
import os, sys
for f in sys.argv[1:]:
    fd = os.open(f, os.O_RDONLY); os.fsync(fd); os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED); os.close(fd)
`, ...files]);

test('the WAL is cut back when it starts again, so writes after a checkpoint read nothing from disk', { skip: !LINUX && 'needs /proc/self/io' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-walappend-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'db.sqlite');
  const db = openDb(file);
  t.after(() => db.close());
  assert.equal(db.pragma('journal_size_limit', { simple: true }), 0);
  db.pragma('wal_autocheckpoint = 0'); // as with the WAL worker running
  db.exec('CREATE TABLE big (id INTEGER PRIMARY KEY, x BLOB)');
  const ins = db.prepare('INSERT INTO big (x) VALUES (randomblob(3000))');
  db.transaction(() => { for (let i = 0; i < 4000; i++) ins.run(); })(); // ~16 MB of WAL
  const grown = fs.statSync(`${file}-wal`).size;
  assert.ok(grown > 15e6, `WAL grew to ${grown}`);
  // The WAL worker's checkpoint, on its own connection: everything copied back.
  const worker = new Database(file);
  const [ck] = worker.pragma('wal_checkpoint(PASSIVE)');
  assert.equal(ck.checkpointed, ck.log);
  evict(file, `${file}-wal`);
  const tx = db.transaction(() => { for (let i = 0; i < 4; i++) ins.run(); });
  const r0 = readBytes();
  for (let i = 0; i < 150; i++) tx(); // ~600 frames, the app's writes over a few minutes
  const fetched = readBytes() - r0;
  worker.close();
  const size = fs.statSync(`${file}-wal`).size;
  assert.ok(size < 4e6, `the WAL was cut back when it started again (${size} bytes)`);
  // Before: every frame write over the old WAL read a block (~2.5 MB fetched here). Now only the
  // database pages the inserts touch (a few, the table's end) may be read.
  assert.ok(fetched < 256 * 1024, `the writes fetched ${fetched} bytes from disk`);
});

// In memory (a tmpfs folder, DB_RAM_DIR) the WAL is kept at its size: appending past its end takes a new
// page of memory on the app's thread, and on a host short of memory that can mean waiting while other
// programs' memory is written out to swap (pwrite64 in rq_qos_wait).
test('in a tmpfs folder the WAL is kept at its size; on a disk it is cut back', async (t) => {
  const { walSizeLimit } = await import('../src/db.js');
  const TMPFS = 0x01021994;
  const EXT4 = 0xef53;
  assert.equal(walSizeLimit('/x/live.db', () => ({ type: TMPFS })), -1);
  assert.equal(walSizeLimit('/x/live.db', () => ({ type: EXT4 })), 0);
  assert.equal(walSizeLimit('/x/live.db', () => { throw new Error('no statfs'); }), 0);
  assert.equal(walSizeLimit(':memory:'), 0);
  // A link to a file in memory counts as memory (DB_PATH is a link to the live copy).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-walsize-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seen = [];
  fs.writeFileSync(path.join(dir, 'real.db'), '');
  fs.mkdirSync(path.join(dir, 'link'));
  fs.symlinkSync(path.join(dir, 'real.db'), path.join(dir, 'link', 'live.db'));
  walSizeLimit(path.join(dir, 'link', 'live.db'), (d) => (seen.push(d), { type: EXT4 }));
  assert.deepEqual(seen, [dir]);
  // The real thing, where the host has a tmpfs at /dev/shm.
  if (LINUX && fs.existsSync('/dev/shm') && fs.statfsSync('/dev/shm').type === TMPFS) {
    const shm = fs.mkdtempSync('/dev/shm/ttu-walsize-');
    t.after(() => fs.rmSync(shm, { recursive: true, force: true }));
    const db = openDb(path.join(shm, 'db.sqlite'));
    t.after(() => db.close());
    assert.equal(db.pragma('journal_size_limit', { simple: true }), -1);
  }
});
