// A database bigger than SQLite's default 16 MB cache must be read from disk
// once and then served from the app's own memory, so a busy host dropping its file cache can't make
// a point statement wait on the disk. Read system calls are counted from /proc/self/io: every page
// SQLite doesn't hold itself is one pread64.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { openDb } from '../src/db.js';

const readCalls = () => Number(/syscr:\s*(\d+)/.exec(fs.readFileSync('/proc/self/io', 'utf8'))[1]);
const linux = fs.existsSync('/proc/self/io');

// ~48 MB of rows, three times SQLite's default cache.
function bigDb(file) {
  const db = openDb(file);
  db.exec('CREATE TABLE big (id INTEGER PRIMARY KEY, body BLOB NOT NULL)');
  const ins = db.prepare('INSERT INTO big (body) VALUES (?)');
  const blob = Buffer.alloc(4000, 7);
  db.transaction(() => {
    for (let i = 0; i < 12000; i++) ins.run(blob);
  })();
  db.close();
}

test('the app holds a database bigger than 16 MB in its own cache, across writes and checkpoints', { skip: !linux && 'needs /proc/self/io' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-dbcache-'));
  const file = path.join(dir, 'app.db');
  try {
    bigDb(file);
    const db = openDb(file);
    assert.equal(db.pragma('mmap_size', { simple: true }), 0, 'memory-mapped reads come from the host cache: keep them off');
    const scan = db.prepare('SELECT SUM(LENGTH(body)) AS n FROM big');
    scan.get(); // the first read comes from the file
    let before = readCalls();
    assert.equal(scan.get().n, 48_000_000);
    const again = readCalls() - before;
    assert.ok(again < 100, `a second full read went to the file ${again} times (16 MB default cache)`);

    // The app writes, the checkpoint worker's own connection copies the WAL back, the app writes
    // again (starting the WAL over): none of that may throw the app's cache away.
    db.prepare('UPDATE big SET body = ? WHERE id = 5').run(Buffer.alloc(4000, 1));
    const worker = new Database(file, { fileMustExist: true });
    worker.pragma('wal_checkpoint(PASSIVE)');
    db.prepare('UPDATE big SET body = ? WHERE id = 6').run(Buffer.alloc(4000, 2));
    worker.close();
    before = readCalls();
    assert.equal(scan.get().n, 48_000_000);
    const afterCheckpoint = readCalls() - before;
    assert.ok(afterCheckpoint < 100, `after a checkpoint a full read went to the file ${afterCheckpoint} times`);
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
