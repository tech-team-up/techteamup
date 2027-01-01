// The cache budget and the background warm-up (src/dbcache.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { openDb, noAccessTimes } from '../src/db.js';
import { cacheBudget, warmDb, worthWarming, CACHE_MIN_BYTES, CACHE_MAX_BYTES } from '../src/dbcache.js';
import { cachedReads } from '../src/cachedreads.js';

const readCalls = () => Number(/syscr:\s*(\d+)/.exec(fs.readFileSync('/proc/self/io', 'utf8'))[1]);
const linux = fs.existsSync('/proc/self/io');
const MB = 2 ** 20;

test('cache budget: the whole database with room to grow, within bounds', () => {
  assert.equal(cacheBudget(0), CACHE_MIN_BYTES / 1024);
  assert.equal(cacheBudget(10 * MB), CACHE_MIN_BYTES / 1024);
  // a live-sized database: 627 MB -> ~940 MB of cache
  assert.equal(cacheBudget(627_527_680), Math.ceil((627_527_680 * 1.5) / 1024));
  assert.equal(cacheBudget(50 * 2 ** 30), CACHE_MAX_BYTES / 1024);
});

test('openDb sizes the cache to the file it opens', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-dbcache-'));
  try {
    const db = openDb(path.join(dir, 'a.db'));
    assert.equal(db.pragma('cache_size', { simple: true }), -cacheBudget(0));
    assert.equal(db.pragma('mmap_size', { simple: true }), 0);
    assert.equal(db.pragma('temp_store', { simple: true }), 2, 'temporary journals and sorts in memory, not files on the app thread');
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function bigDb(file) {
  const db = openDb(file);
  db.exec('CREATE TABLE big (id INTEGER PRIMARY KEY, body BLOB NOT NULL); CREATE INDEX big_body ON big(substr(body, 1, 40))');
  const ins = db.prepare('INSERT INTO big (body) VALUES (?)');
  // Long text before a short column, like a task's brief before its status: the status is read by
  // walking the brief's overflow pages.
  db.exec('CREATE TABLE long (id INTEGER PRIMARY KEY, brief TEXT NOT NULL, status TEXT NOT NULL)');
  const long = db.prepare('INSERT INTO long (brief, status) VALUES (?, ?)');
  db.transaction(() => {
    for (let i = 0; i < 8000; i++) ins.run(Buffer.alloc(4000, i % 251));
    for (let i = 0; i < 600; i++) long.run('word '.repeat(4000 + i), i % 3 ? 'done' : 'working');
  })();
  db.close();
}

test('warm-up: after it every table and index is read without touching the file', { skip: !linux && 'needs /proc/self/io' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-dbcache-'));
  const file = path.join(dir, 'app.db');
  try {
    bigDb(file);
    const db = openDb(file);
    const done = await warmDb(db);
    assert.equal(done.skipped, '');
    assert.ok(done.objects >= 4, `warmed ${done.objects} objects`);
    assert.ok(done.pages >= 8000, `warmed ${done.pages} pages`);
    const before = readCalls();
    assert.equal(db.prepare('SELECT SUM(LENGTH(body)) AS n FROM big').get().n, 32_000_000);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM big INDEXED BY big_body WHERE substr(body, 1, 40) >= ?').get(Buffer.alloc(0)).n, 8000);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM long WHERE status = 'working'").get().n, 200);
    // The long values themselves (their overflow pages) come from the cache too: SQLite used to read
    // them straight from the file on every read, whatever its cache held (cachedreads.js; a machine
    // that can't build it runs as stock SQLite).
    if (!cachedReads()?.missing) assert.equal(db.prepare('SELECT SUM(LENGTH(CAST(brief AS BLOB))) AS n FROM long').get().n, 12_898_500);
    const reads = readCalls() - before;
    assert.ok(reads < 100, `reads after the warm-up went to the file ${reads} times`);
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a database that already lives in memory is not warmed; one on a disk is', () => {
  assert.equal(worthWarming('/x/live.db', () => ({ type: 0x01021994 })), false);
  assert.equal(worthWarming('/x/live.db', () => ({ type: 0xef53 })), true);
  assert.equal(worthWarming('/x/live.db', () => { throw new Error('no statfs'); }), true);
  assert.equal(worthWarming(':memory:'), false);
  const server = fs.readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(server, /if \(!worthWarming\(db\.name\)\)[^\n]*\n\s*else warmDb\(/, 'the app asks before it warms');
});

// A token ledger of 79,000 pages pulled in one go held every page for half a second to a second after
// each start: a big table or index is pulled a stretch at a time, whatever its rows look like.
test('warm-up gives the thread back part way through a big table or index', { skip: !linux && 'needs /proc/thread-self/io' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-dbcache-'));
  const file = path.join(dir, 'app.db');
  try {
    const made = openDb(file);
    made.exec('CREATE TABLE ledger (id INTEGER PRIMARY KEY, body BLOB NOT NULL); CREATE INDEX ledger_body ON ledger(body)');
    const ins = made.prepare('INSERT INTO ledger (id, body) VALUES (?, ?)');
    // ids with a wide gap in the middle: a stretch is a number of rows, not of ids
    made.transaction(() => {
      for (let i = 0; i < 24_000; i++) ins.run(i < 12_000 ? i - 50 : i + 5e9, Buffer.alloc(900, i % 251));
    })();
    made.close();
    const db = openDb(file);
    const pages = (name) => db.prepare('SELECT COUNT(*) AS n FROM dbstat WHERE name = ?').get(name).n;
    const size = { table: pages('ledger'), index: pages('ledger_body') };
    assert.ok(size.table > 5000 && size.index > 5000, JSON.stringify(size));
    db.close();
    const cold = openDb(file);
    const threadReads = () => Number(/syscr:\s*(\d+)/.exec(fs.readFileSync('/proc/thread-self/io', 'utf8'))[1]);
    let most = 0;
    let was = threadReads();
    let on = true;
    const turn = () => {
      const now = threadReads();
      most = Math.max(most, now - was);
      was = now;
      if (on) setImmediate(turn);
    };
    turn();
    const done = await warmDb(cold);
    on = false;
    assert.equal(done.skipped, '');
    assert.ok(done.stretches > done.objects + 4, `${done.stretches} stretches for ${done.objects} objects`);
    assert.ok(most < size.table, `${most} pages read in one stretch`);
    const before = threadReads();
    for (const name of ['ledger', 'ledger_body']) cold.prepare('SELECT COUNT(*) AS n FROM dbstat WHERE name = ?').get(name);
    assert.ok(threadReads() - before < 20, 'every page of both is in the cache');
    cold.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('warm-up stops when the cache is full, when the app stops, and skips a database in memory', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-dbcache-'));
  const file = path.join(dir, 'app.db');
  try {
    bigDb(file);
    const db = openDb(file);
    db.pragma('cache_size = -4096'); // 4 MB: far less than the file
    const full = await warmDb(db);
    assert.equal(full.skipped, 'cache full');
    let stop = false;
    const stopped = warmDb(db, { isStopped: () => stop });
    stop = true;
    assert.equal((await stopped).skipped, 'stopped');
    db.close();
    assert.equal((await warmDb(db)).skipped, 'stopped', 'a closed database ends it quietly');
    const mem = openDb(':memory:');
    assert.equal((await warmDb(mem)).skipped, 'in memory');
    mem.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


const hasChattr = linux && spawnSync('sh', ['-c', 'command -v lsattr && command -v chattr']).status === 0;
test('the data folder and its database files keep no access times', { skip: !hasChattr && 'no chattr here' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-noatime-'));
  try {
    const probe = path.join(dir, 'probe');
    fs.writeFileSync(probe, '');
    if (spawnSync('chattr', ['+A', probe]).status !== 0) return t.skip('this filesystem has no file attributes');
    fs.rmSync(probe);
    const db = openDb(path.join(dir, 'a.db'));
    noAccessTimes(db.name); // as the app does when it starts
    // files made after it (each fresh -wal and -shm) get the flag from the folder
    db.exec('CREATE TABLE IF NOT EXISTS x(a); INSERT INTO x VALUES (1)');
    db.pragma('wal_checkpoint(TRUNCATE)');
    const attrs = (f) => spawnSync('lsattr', ['-d', f], { encoding: 'utf8' }).stdout.split(/\s/)[0];
    // A read after a write would otherwise update the file's access time, which takes a filesystem
    // journal entry: when the disk's journal is full the read waits for it (wait_transaction_locked).
    // The folder's flag is what new files (each fresh -wal and -shm) inherit.
    fs.writeFileSync(path.join(dir, 'later'), ''); // made after: inherits it
    for (const f of [dir, path.join(dir, 'a.db'), path.join(dir, 'a.db-wal'), path.join(dir, 'a.db-shm'), path.join(dir, 'later')]) assert.match(attrs(f), /A/, f);
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
