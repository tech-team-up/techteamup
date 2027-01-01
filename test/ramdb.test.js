// The live database in memory, a durable copy on disk (ramdb.js, walsyncworker.js).
// A one-row commit sat 1-9 s in pwrite64 of the WAL waiting on the host's ext4 journal while other
// programs loaded the shared disk, freezing every page: on ext4 each WAL write starts a journal
// transaction (the change time and with it the inode's change counter move), and the journal is shared
// with everything else on the disk. With DB_RAM_DIR the app's thread writes only to memory, and the
// WAL worker keeps the durable copy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { openDb } from '../src/db.js';
import { createWalSync } from '../src/walsync.js';
import { prepareRamDb, leaveRamDb, durablePathOf } from '../src/ramdb.js';

const quiet = { log() {}, error() {} };
const shm = fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir();
const fixture = new URL('./fixtures/walsync-commits.js', import.meta.url).pathname;
const slow = new URL('./fixtures/walsync-slowdisk.js', import.meta.url).pathname;
const hasStrace = (() => {
  try {
    execFileSync('strace', ['-V'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

function dirs() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-ramdb-'));
  const ram = fs.mkdtempSync(path.join(shm, 'ttu-ramdb-'));
  return { dir, ram, dbPath: path.join(dir, 'app.db'), done: () => [dir, ram].forEach((d) => fs.rmSync(d, { recursive: true, force: true })) };
}

// A small seeded random source, so a failure can be replayed.
function rng(seed) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 4294967296;
  };
}

const hash = (b) => crypto.createHash('sha1').update(b).digest('hex');

// Opens a copy of the durable files as they are right now (what a power cut would leave) and returns
// its rows, after SQLite's own recovery has read the copied WAL.
function durableRows(durable, into) {
  fs.mkdirSync(into, { recursive: true });
  const copy = path.join(into, 'app.db');
  fs.copyFileSync(durable, copy);
  if (fs.existsSync(`${durable}-wal`)) fs.copyFileSync(`${durable}-wal`, `${copy}-wal`);
  const d = new Database(copy);
  try {
    assert.equal(d.pragma('integrity_check', { simple: true }), 'ok');
    return new Map(d.prepare('SELECT id, v FROM r').all().map((x) => [x.id, hash(x.v)]));
  } finally {
    d.close();
  }
}

// Commits a mix of inserts, rewrites (pages grow and shrink) and deletes, some in transactions, from
// the app's connection and now and then from another program's connection that checkpoints by itself.
function writeSome({ db, other, model, rand, n }) {
  const put = (conn, id, v) => conn.prepare('INSERT INTO r (id, v) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET v = excluded.v').run(id, v);
  for (let k = 0; k < n; k++) {
    const conn = other && rand() < 0.1 ? other : db;
    const batch = rand() < 0.2 ? 2 + Math.floor(rand() * 8) : 1;
    conn.transaction(() => {
      for (let b = 0; b < batch; b++) {
        const id = 1 + Math.floor(rand() * 400);
        if (rand() < 0.15) {
          conn.prepare('DELETE FROM r WHERE id = ?').run(id);
          model.delete(id);
        } else {
          const v = crypto.randomBytes(10 + Math.floor(rand() ** 3 * 20000));
          put(conn, id, v);
          model.set(id, hash(v));
        }
      }
    })();
  }
}

test('the app thread writes the database only in memory; a worker keeps the durable copy', { skip: !hasStrace && 'strace not installed' }, () => {
  const t = dirs();
  try {
    const trace = path.join(t.dir, 'trace.txt');
    const out = spawnSync('strace', ['-f', '-qq', '-ttt', '-y', '-e', 'trace=write,pwrite64,writev,pwritev,fsync,fdatasync,ftruncate', '-o', trace, process.execPath, fixture, t.dbPath, 'ram', t.ram], { encoding: 'utf8', timeout: 90000 });
    assert.equal(out.status, 0, out.stderr);
    const r = JSON.parse(out.stdout.trim().split('\n').pop());
    const ram = fs.realpathSync(t.ram);
    assert.ok(r.live.startsWith(ram + path.sep), `live database ${r.live} is in the memory folder`);
    const main = new Set();
    const workerFiles = new Set();
    for (const line of fs.readFileSync(trace, 'utf8').split('\n')) {
      const m = line.match(/^(\d+)\s+([\d.]+)\s+\w+\(\d+<([^>]*)>/);
      if (!m || Number(m[2]) < r.t0 || Number(m[2]) > r.t1 || !m[3].startsWith('/') || (m[3].startsWith('/dev/') && !m[3].startsWith(ram + path.sep))) continue;
      if (m[1] === String(r.tid)) main.add(m[3]);
      else workerFiles.add(m[3]);
    }
    const onDisk = [...main].filter((f) => !f.startsWith(ram + path.sep));
    assert.deepEqual(onDisk, [], `the app's thread wrote to files on disk: ${onDisk.join(', ')}`);
    assert.ok(main.has(`${r.live}-wal`), 'the commits went to the WAL in memory');
    assert.ok(workerFiles.has(`${r.durable}-wal`), `the worker wrote the durable WAL (wrote ${[...workerFiles].join(', ')})`);
    assert.ok(r.stats.frames > 0 && r.stats.generations >= 1 && r.stats.checkpoints >= 1, JSON.stringify(r.stats));
    // The durable copy is readable by this user only.
    for (const f of [r.durable, `${r.durable}-wal`]) assert.equal(fs.statSync(f).mode & 0o077, 0, `${f} mode`);
  } finally {
    t.done();
  }
});

test('the durable copy holds exactly what was committed, through many WAL restarts and outside checkpoints', async () => {
  const t = dirs();
  const { durable } = prepareRamDb({ dbPath: t.dbPath, ramDir: t.ram, log: quiet });
  const db = openDb(t.dbPath);
  // A pass happens only when asked (stats), so each check below looks at a moment between passes.
  const sync = createWalSync({ db, durable, syncMs: 3_600_000, checkpointPages: 40, log: quiet });
  const other = new Database(t.dbPath);
  try {
    other.pragma('busy_timeout = 5000');
    other.pragma('wal_autocheckpoint = 1');
    db.exec('CREATE TABLE r (id INTEGER PRIMARY KEY, v BLOB)');
    const model = new Map();
    const rand = rng(1385);
    for (let round = 0; round < 40; round++) {
      writeSome({ db, other, model, rand, n: 25 });
      await sync.stats();
      assert.deepEqual(durableRows(durable, path.join(t.dir, `copy-${round}`)), model, `round ${round}`);
    }
    const s = await sync.stats();
    assert.ok(s.generations >= 10, `the live WAL started again ${s.generations} times`);
    assert.ok(s.checkpoints >= 10, `${s.checkpoints} checkpoints`);
    assert.equal(db.pragma('wal_autocheckpoint', { simple: true }), 0, 'the app connection never checkpoints itself');
  } finally {
    other.close();
    await sync.stop();
    db.close();
    t.done();
  }
});

test('an app restart keeps the live copy; a host restart restores it from the durable copy', async () => {
  const t = dirs();
  const model = new Map();
  const rand = rng(7);
  const run = async (expectRows) => {
    const { durable, live } = prepareRamDb({ dbPath: t.dbPath, ramDir: t.ram, log: quiet });
    const db = openDb(t.dbPath);
    const sync = createWalSync({ db, durable, syncMs: 3_600_000, checkpointPages: 40, log: quiet });
    db.exec('CREATE TABLE IF NOT EXISTS r (id INTEGER PRIMARY KEY, v BLOB)');
    if (expectRows) assert.deepEqual(new Map(db.prepare('SELECT id, v FROM r').all().map((x) => [x.id, hash(x.v)])), model);
    const first = await sync.stats();
    writeSome({ db, model, rand, n: 60 });
    await sync.stats();
    assert.deepEqual(durableRows(durable, path.join(t.dir, `copy-${Math.random()}`)), model);
    await sync.stop();
    db.close();
    return { first, live, durable };
  };
  try {
    const a = await run(false);
    assert.equal(fs.readlinkSync(t.dbPath), a.live, 'DB_PATH is a link to the live copy');
    // App restart: the live copy is still in memory and the durable copy already matches it.
    const b = await run(true);
    assert.equal(b.first.rebuildCopied, false, 'a clean restart finds the durable copy already the same');
    assert.equal(b.first.rebuildPages, 0);
    // Host restart: memory is empty.
    fs.rmSync(t.ram, { recursive: true, force: true });
    const c = await run(true);
    assert.ok(fs.existsSync(a.live), 'restored into memory');
    assert.equal(c.first.rebuilds, 0, 'made from the durable copy, so there is nothing to compare');
  } finally {
    t.done();
  }
});

test('the first start in memory moves the database; without DB_RAM_DIR it goes back on disk', () => {
  const t = dirs();
  try {
    const db = openDb(t.dbPath);
    db.exec('CREATE TABLE r (id INTEGER PRIMARY KEY, v BLOB)');
    db.prepare('INSERT INTO r VALUES (1, ?)').run(Buffer.from('one'));
    db.close();
    const { live, durable } = prepareRamDb({ dbPath: t.dbPath, ramDir: t.ram, log: quiet });
    assert.ok(fs.lstatSync(t.dbPath).isSymbolicLink());
    assert.equal(durable, durablePathOf(t.dbPath));
    for (const f of [live, durable]) {
      const r = new Database(f, { readonly: true });
      assert.equal(r.prepare('SELECT v FROM r').get().v.toString(), 'one');
      r.close();
    }
    // A second app connection writes through the link, into memory.
    const db2 = openDb(t.dbPath);
    db2.prepare('INSERT INTO r VALUES (2, ?)').run(Buffer.from('two'));
    db2.close();
    assert.ok(leaveRamDb({ dbPath: t.dbPath, log: quiet }));
    assert.ok(fs.lstatSync(t.dbPath).isFile());
    const back = new Database(t.dbPath, { readonly: true });
    assert.equal(back.prepare('SELECT COUNT(*) n FROM r').get().n, 2);
    back.close();
    assert.ok(!fs.existsSync(live) && !fs.existsSync(durable), 'the memory copy is gone and the old durable copy set aside');
    assert.equal(leaveRamDb({ dbPath: t.dbPath, log: quiet }), false, 'a plain file is left alone');
  } finally {
    t.done();
  }
});

test('a worker that stops is started again and carries on with the durable copy', async () => {
  const t = dirs();
  const { durable } = prepareRamDb({ dbPath: t.dbPath, ramDir: t.ram, log: quiet });
  const db = openDb(t.dbPath);
  const errors = [];
  const sync = createWalSync({ db, durable, syncMs: 3_600_000, checkpointPages: 40, log: { error: (m) => errors.push(m) } });
  try {
    db.exec('CREATE TABLE r (id INTEGER PRIMARY KEY, v BLOB)');
    const model = new Map();
    writeSome({ db, model, rand: rng(3), n: 50 });
    await sync.stats();
    const worker = sync.worker();
    const gone = new Promise((r) => worker.once('exit', r));
    worker.ref();
    worker.kill('SIGKILL');
    await gone;
    // Written while no worker runs: on disk once the new one runs.
    writeSome({ db, model, rand: rng(4), n: 50 });
    assert.equal(db.pragma('wal_autocheckpoint', { simple: true }), 0, 'the app connection still never checkpoints');
    let s = null;
    for (let i = 0; i < 50 && !s; i++) {
      await new Promise((r) => setTimeout(r, 100));
      s = await sync.stats();
    }
    assert.ok(s && s.rebuilds === 0 && s.resumed, `a new worker carries on: ${JSON.stringify(s)}`);
    assert.deepEqual(durableRows(durable, path.join(t.dir, 'copy')), model);
    assert.match(errors.join('\n'), /started again/);
  } finally {
    await sync.stop();
    db.close();
    t.done();
  }
});

// SQLite takes one lock for the whole process while it makes or removes a database's -shm file. The durable
// copy was opened inside the app, so when the busy disk held that open for 1.5 s, the app's next write to
// its own database, in memory, waited for the lock as long.
test('a disk that holds the durable copy up never holds the app up', { skip: !hasStrace && 'strace not installed' }, () => {
  const t = dirs();
  const delay = 1500;
  try {
    const shmFile = `${durablePathOf(path.join(fs.realpathSync(t.dir), 'app.db'))}-shm`;
    const out = spawnSync('strace', ['-f', '-qq', '--seccomp-bpf', '-o', path.join(t.dir, 'trace.txt'), '-P', shmFile, '-e', 'trace=openat', '-e', `inject=openat:delay_enter=${delay * 1000}`, process.execPath, slow, path.join(fs.realpathSync(t.dir), 'app.db'), t.ram, '4'], { encoding: 'utf8', timeout: 90_000 });
    assert.equal(out.status, 0, out.stderr);
    const r = JSON.parse(out.stdout.trim().split('\n').pop());
    assert.ok(r.generations >= 3, `the live WAL started again ${r.generations} times`);
    assert.ok(fs.readFileSync(path.join(t.dir, 'trace.txt'), 'utf8').includes('DELAYED'), 'the disk was slow for the durable copy');
    assert.ok(r.worst < delay / 2, `a commit waited ${r.worst} ms while the durable copy waited for its disk`);
  } finally {
    t.done();
  }
});

test('another program opening the durable copy never costs it a commit', async () => {
  const t = dirs();
  const { durable } = prepareRamDb({ dbPath: t.dbPath, ramDir: t.ram, log: quiet });
  const db = openDb(t.dbPath);
  const sync = createWalSync({ db, durable, syncMs: 3_600_000, checkpointPages: 40, log: quiet });
  const model = new Map();
  const rand = rng(11);
  let n = 0;
  const round = async (what) => {
    writeSome({ db, model, rand, n: 25 });
    await sync.stats();
    await sync.stats(); // a copy made afresh is made on the pass after
    assert.deepEqual(durableRows(durable, path.join(t.dir, `copy-${n++}`)), model, what);
  };
  try {
    db.exec('CREATE TABLE r (id INTEGER PRIMARY KEY, v BLOB)');
    for (let k = 0; k < 3; k++) await round('nobody else has it open');
    // Closing as its last user, SQLite removes the WAL file.
    const brief = new Database(durable);
    brief.prepare('SELECT COUNT(*) FROM r').get();
    brief.close();
    for (let k = 0; k < 6; k++) await round('after a program opened and closed it');
    // Left open: what that program knows of the WAL is out of date by the time it is folded in.
    const open = new Database(durable);
    open.prepare('SELECT COUNT(*) FROM r').get();
    for (let k = 0; k < 12; k++) await round('while a program has it open');
    open.close();
    for (let k = 0; k < 6; k++) await round('after that program closed it');
  } finally {
    await sync.stop();
    db.close();
    t.done();
  }
});

test('the app killed outright, the durable copy is finished and nothing is left running', async () => {
  const t = dirs();
  try {
    const app = spawn(process.execPath, ['--input-type=module', '-e', `
      import { openDb } from ${JSON.stringify(new URL('../src/db.js', import.meta.url).href)};
      import { prepareRamDb } from ${JSON.stringify(new URL('../src/ramdb.js', import.meta.url).href)};
      import { createWalSync } from ${JSON.stringify(new URL('../src/walsync.js', import.meta.url).href)};
      const { durable } = prepareRamDb({ dbPath: ${JSON.stringify(t.dbPath)}, ramDir: ${JSON.stringify(t.ram)}, log: {} });
      const db = openDb(${JSON.stringify(t.dbPath)});
      const sync = createWalSync({ db, durable, syncMs: 3_600_000, log: {} });
      db.exec('CREATE TABLE r (id INTEGER PRIMARY KEY, v BLOB)');
      await sync.stats();
      // A service manager signals every process of the service at once: the copy is only done when the app says so.
      process.kill(sync.worker().pid, 'SIGTERM');
      await new Promise((r) => setTimeout(r, 200));
      const again = await sync.stats();
      db.prepare('INSERT INTO r VALUES (1, ?)').run(Buffer.from('last words'));
      console.log(JSON.stringify({ pid: sync.worker().pid, durable, kept: again?.rebuilds === 1 }));
      setInterval(() => {}, 1000);
    `], { stdio: ['ignore', 'pipe', 'inherit'] });
    const line = await new Promise((r, no) => {
      app.stdout.once('data', (d) => r(JSON.parse(String(d))));
      app.once('exit', () => no(new Error('the app stopped by itself')));
    });
    assert.ok(line.kept, 'the signal did not end the copying');
    app.kill('SIGKILL');
    const running = () => {
      try {
        process.kill(line.pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 200 && running(); i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(running(), false, 'the copying process ended with the app');
    assert.deepEqual(durableRows(line.durable, path.join(t.dir, 'copy')), new Map([[1, hash(Buffer.from('last words'))]]));
  } finally {
    t.done();
  }
});
