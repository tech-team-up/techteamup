// Restarts of an app with its database in memory. Each release used to leave the copy on disk unequal to
// the live one (commits made while the copier finished, or a start that wrote more than 1,000 pages before
// it ran), so the whole database was copied again; releases a few minutes apart each cut that copy off and
// began another, each stop waited for it, and for 18 minutes nothing new was on disk.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { openDb } from '../src/db.js';
import { prepareRamDb } from '../src/ramdb.js';
import { createWalSync } from '../src/walsync.js';
import { powerCut } from './powercut.js';

const app = new URL('./fixtures/walsync-restart.js', import.meta.url).pathname;
const LIMIT = 300_000;
const shm = fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir();
const hasStrace = (() => {
  try {
    execFileSync('strace', ['-V'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

function dirs() {
  // Both in memory: what is judged here is what was written and in which order, and a slow disk has its own test.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(shm, 'ttu-restart-disk-')));
  const ram = fs.mkdtempSync(path.join(shm, 'ttu-restart-'));
  const dbPath = path.join(dir, 'app.db');
  return { dir, ram, dbPath, live: path.join(ram, 'app.db'), durable: path.join(dir, 'durable', 'app.db'), done: () => [dir, ram].forEach((d) => fs.rmSync(d, { recursive: true, force: true })) };
}
const parse = (out) => JSON.parse(out.trim().split('\n').pop());
function life(t, o = {}) {
  const r = spawnSync(process.execPath, [app, t.dbPath, t.ram, JSON.stringify(o)], { encoding: 'utf8', timeout: 90_000 });
  assert.ok(r.status === 0 || (o.crash && r.signal === 'SIGKILL'), `${r.status} ${r.signal} ${r.stderr}`);
  return parse(r.stdout);
}
const SUM = 'SELECT COUNT(*) n, SUM(id) ids, hex(MAX(v)) v FROM r';
// What a power cut at this moment would leave, read by SQLite's own recovery.
let cuts = 0;
function afterPowerCut(t, sql = SUM) {
  const copy = path.join(t.dir, `cut-${cuts++}.db`);
  powerCut(t.durable, copy);
  const d = new Database(copy);
  try {
    assert.equal(d.pragma('integrity_check', { simple: true }), 'ok');
    return d.prepare(sql).get();
  } finally {
    d.close();
    for (const s of ['', '-wal', '-shm']) fs.rmSync(copy + s, { force: true });
  }
}
const ended = async (pid) => {
  for (let i = 0; i < 600; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`process ${pid} did not end`);
};

test('a restart carries on with the copy on disk: no comparing, no copying', { timeout: LIMIT }, async () => {
  const t = dirs();
  try {
    life(t, { rows: 300 });
    for (const [what, o] of [
      ['after a quiet stop', {}],
      ['after commits all through the stop', { rows: 20, late: true }],
      ['after a start that wrote 1,500 pages before the copier ran', { first: 1500 }],
      ['after a WAL that started again', { rows: 2500, hold: 1500 }],
      ['after the copier was killed', { rows: 50, crash: 'copier' }],
      ['after the app was killed', { rows: 50, crash: 'app' }],
    ]) {
      const a = life(t, o);
      if (o.crash) await ended(a.pid);
      if (o.crash !== 'copier') assert.deepEqual(afterPowerCut(t), a.sum, `${what}: everything committed is on disk`);
      const b = life(t);
      assert.equal(b.stats.rebuilds, 0, `${what}: ${JSON.stringify(b.stats)}`);
      assert.equal(b.stats.resumed, 'carried on', what);
      assert.deepEqual(b.sum, a.sum, what);
      assert.deepEqual(afterPowerCut(t), a.sum, what);
      assert.deepEqual(b.copy, { up_to_date: true, since: null });
    }
  } finally {
    t.done();
  }
});

test('something else wrote the live database while the app was down: only what differs is written, as one transaction', { timeout: LIMIT }, async () => {
  const t = dirs();
  try {
    const before = life(t, { rows: 3000 }).sum;
    const other = new Database(t.live);
    other.prepare('UPDATE r SET v = randomblob(3000) WHERE id % 100 = 7').run();
    other.prepare('INSERT INTO r (v) VALUES (randomblob(200))').run();
    other.close(); // the last one out: the WAL is folded in and gone
    fs.writeFileSync(`${t.durable}.tmp`, 'a whole copy an earlier version began');
    const size = fs.statSync(t.live).size / 4096;
    const inode = fs.statSync(t.durable).ino;
    // Every moment of the way there, the copy on disk is a whole database: as it was, or as it is now.
    const child = spawn(process.execPath, [app, t.dbPath, t.ram, JSON.stringify({ rows: 0, hold: 700 })], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    const closed = new Promise((r) => child.once('close', r));
    let seen = 0;
    while (child.exitCode === null && child.signalCode === null) {
      const s = afterPowerCut(t);
      assert.ok(s.n === before.n || s.n >= before.n + 1, JSON.stringify(s));
      if (s.n === before.n) assert.deepEqual(s, before);
      seen++;
      await new Promise((r) => setTimeout(r, 5));
    }
    await closed;
    assert.equal(child.signalCode, null, 'the app ended by itself');
    const a = parse(out);
    assert.ok(seen > 0);
    assert.equal(a.stats.rebuilds, 1);
    assert.equal(a.stats.rebuildCopied, false);
    assert.ok(a.stats.rebuildPages > 25 && a.stats.rebuildPages < size / 4, `${a.stats.rebuildPages} of ${size} pages`);
    assert.equal(fs.statSync(t.durable).ino, inode, 'the same file');
    assert.ok(!fs.existsSync(`${t.durable}.tmp`), 'nothing is left lying about');
    assert.deepEqual(afterPowerCut(t), a.sum);
    const b = life(t);
    assert.equal(b.stats.rebuilds, 0, JSON.stringify(b.stats));
    assert.deepEqual(afterPowerCut(t), b.sum);
  } finally {
    t.done();
  }
});

test('a copier killed at any moment leaves a whole database on disk, and the next one brings it level', { timeout: LIMIT }, async () => {
  const t = dirs();
  try {
    let known = life(t, { rows: 1200 }).sum;
    for (let k = 0; k < 14; k++) {
      // Every third time it has a comparison to do as well.
      if (k % 3 === 0) {
        const other = new Database(t.live);
        other.prepare('UPDATE r SET v = randomblob(3000) WHERE id % 50 = ?').run(k);
        other.close();
      }
      const child = spawn(process.execPath, [app, t.dbPath, t.ram, JSON.stringify({ say: true, nowait: true, rows: 900, hold: 60_000 })], { stdio: ['ignore', 'pipe', 'inherit'] });
      const { pid } = JSON.parse(String(await new Promise((r) => child.stdout.once('data', r))).split('\n')[0]);
      await new Promise((r) => setTimeout(r, 40 + k * 35));
      const gone = new Promise((r) => child.once('exit', r));
      process.kill(pid, 'SIGKILL');
      child.kill('SIGKILL');
      await gone;
      await ended(pid);
      const cut = afterPowerCut(t);
      assert.ok(cut.n >= known.n, `round ${k}: ${cut.n} rows on disk, ${known.n} were safe before`);
      const next = life(t);
      assert.ok(next.sum.n >= cut.n);
      assert.deepEqual(afterPowerCut(t), next.sum, `round ${k}`);
      known = next.sum;
    }
  } finally {
    t.done();
  }
});

test('a copy on disk that is missing or no database is written whole, and a second start carries on with a part-made one', { timeout: LIMIT }, () => {
  const t = dirs();
  try {
    life(t, { rows: 4000 });
    for (const break_ of [() => fs.rmSync(t.durable), () => fs.writeFileSync(t.durable, 'not a database')]) {
      break_();
      for (const s of ['-wal', '-shm']) fs.rmSync(t.durable + s, { force: true });
      // The first 4 MB as an earlier start left them, and rubbish after.
      const half = fs.readFileSync(t.live).subarray(0, 4 * 2 ** 20);
      fs.writeFileSync(`${t.durable}.tmp`, Buffer.concat([half, Buffer.alloc(1000, 7)]));
      const a = life(t, { rows: 5 });
      assert.equal(a.stats.rebuildCopied, true);
      assert.ok(!fs.existsSync(`${t.durable}.tmp`));
      assert.deepEqual(afterPowerCut(t), a.sum);
    }
  } finally {
    t.done();
  }
});

test('a copier left over from the app before is waited for, and the log says so once and when it is over', { timeout: LIMIT }, async () => {
  const t = dirs();
  try {
    life(t, { rows: 10 });
    const lock = new Database(`${t.live}-copying`);
    lock.exec('BEGIN EXCLUSIVE');
    const child = spawn(process.execPath, [app, t.dbPath, t.ram, JSON.stringify({ rows: 3, tellMs: 300 })], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    const closed = new Promise((r) => child.once('close', r));
    await new Promise((r) => setTimeout(r, 7000)); // longer than the 5 s it once gave up after
    lock.exec('COMMIT');
    lock.close();
    await closed;
    const a = parse(out);
    const errors = a.lines.filter((l) => l.startsWith('error'));
    assert.equal(errors.length, 1, a.lines.join('\n'));
    assert.match(errors[0], /changes made since \d{4}-.*Z are not on disk yet: the copier of the app before this one is still finishing/);
    assert.match(a.lines.at(-1), /^log database: everything is on disk, [\d.]+ s after/);
    assert.equal(a.stats.rebuilds, 0);
    assert.deepEqual(afterPowerCut(t), a.sum);
  } finally {
    t.done();
  }
});

// Every sync of the copy on disk takes a second here, as on the busy disk.
test('a stop on a busy disk takes seconds, with a comparison or a whole copy under way', { timeout: LIMIT, skip: !hasStrace && 'strace not installed' }, async () => {
  const t = dirs();
  try {
    life(t, { rows: 12_000 }); // ~48 MB: 12 stretches
    for (const whole of [false, true]) {
      if (whole) fs.rmSync(t.durable);
      else {
        const other = new Database(t.live);
        other.prepare('UPDATE r SET v = randomblob(3000) WHERE id % 20 = 3').run();
        other.close();
      }
      const child = spawn('strace', ['-f', '-qq', '--seccomp-bpf', '-o', path.join(t.dir, 'trace.txt'), '-e', 'trace=fdatasync', '-e', 'inject=fdatasync:delay_enter=1000000', process.execPath, app, t.dbPath, t.ram, JSON.stringify({ nowait: true, hold: 2500 })], { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      const t0 = Date.now();
      await new Promise((r) => child.once('close', r)); // every process of it gone
      const a = parse(out);
      assert.ok(Date.now() - t0 < 15_000, `gone after ${Date.now() - t0} ms`);
      assert.ok(a.stopMs < 4000, `the stop took ${a.stopMs} ms`);
      assert.ok(fs.readFileSync(path.join(t.dir, 'trace.txt'), 'utf8').includes('DELAYED'), 'the disk was slow');
      if (whole) assert.ok(fs.statSync(`${t.durable}.tmp`).size >= 4 * 2 ** 20, 'the part-made copy is kept');
    }
    const b = life(t);
    assert.deepEqual(afterPowerCut(t), b.sum);
  } finally {
    t.done();
  }
});

test('a program that closes the copy on disk just after a comparison costs it nothing', { timeout: LIMIT }, async () => {
  const t = dirs();
  const { durable } = prepareRamDb({ dbPath: t.dbPath, ramDir: t.ram, log: {} });
  const db = openDb(t.dbPath, { checkpoints: false });
  let sync = null;
  try {
    db.exec('CREATE TABLE r (id INTEGER PRIMARY KEY, v BLOB)');
    const put = db.prepare('INSERT INTO r (v) VALUES (randomblob(3000))');
    for (let i = 0; i < 500; i++) put.run();
    sync = createWalSync({ db, durable, syncMs: 3_600_000, log: { log() {}, error() {} } });
    await sync.stats();
    for (let k = 0; k < 4; k++) {
      // The copier gone, the live file changed past it, and a program with the copy on disk open.
      const w = sync.worker();
      const gone = new Promise((r) => w.once('exit', r));
      w.ref();
      w.kill('SIGKILL');
      await gone;
      db.prepare('UPDATE r SET v = randomblob(3000) WHERE id % 30 = ?').run(k);
      db.pragma('wal_checkpoint(TRUNCATE)');
      put.run();
      const other = new Database(t.durable);
      other.prepare('SELECT COUNT(*) FROM r').get();
      let s = null;
      for (let i = 0; i < 100 && !s; i++) {
        await new Promise((r) => setTimeout(r, 100));
        s = await sync.stats();
      }
      assert.equal(s.rebuilds, 1, JSON.stringify(s));
      assert.ok(s.rebuildPages > 10);
      assert.deepEqual(afterPowerCut(t), db.prepare(SUM).get());
      other.close();
      put.run();
      for (let i = 0; i < 3; i++) await sync.stats();
      assert.deepEqual(afterPowerCut(t), db.prepare(SUM).get(), `round ${k}`);
    }
  } finally {
    await sync?.stop();
    db.close();
    t.done();
  }
});

test('a program that closes the copy on disk just as the live WAL starts again costs it nothing', { timeout: LIMIT }, async () => {
  const t = dirs();
  const { durable } = prepareRamDb({ dbPath: t.dbPath, ramDir: t.ram, log: {} });
  const db = openDb(t.dbPath, { checkpoints: false });
  const sync = createWalSync({ db, durable, syncMs: 3_600_000, checkpointPages: 30, log: { log() {}, error() {} } });
  try {
    db.exec('CREATE TABLE r (id INTEGER PRIMARY KEY, v BLOB)');
    const put = db.prepare('INSERT INTO r (v) VALUES (randomblob(3000))');
    await sync.stats();
    for (let k = 0; k < 5; k++) {
      for (let i = 0; i < 5; i++) put.run();
      await sync.stats();
      const other = new Database(t.durable); // knows the WAL as it is now
      other.prepare('SELECT COUNT(*) FROM sqlite_master').get();
      for (let i = 0; i < 40; i++) put.run();
      const before = await sync.stats(); // copied, and all of it back in the live file
      put.run(); // so this starts the live WAL again
      other.close(); // folds in what it knew, and the WAL file goes
      for (let i = 0; i < 3; i++) await sync.stats();
      assert.ok(before.checkpoints > 0);
      assert.deepEqual(afterPowerCut(t), db.prepare(SUM).get(), `round ${k}`);
    }
  } finally {
    await sync.stop();
    db.close();
    t.done();
  }
});

// In one run of these tests in eight a copier that had saved everything never ended: process.exit waited for a
// thread of Node's that was waiting for it. It held its lock, and the next copier waited for that for good.
test('a copier told to stop ends at once, without waiting for threads of its own', { timeout: LIMIT }, async () => {
  const t = dirs();
  try {
    for (const inMemory of [true, false]) {
      const dbPath = inMemory ? t.dbPath : path.join(t.dir, 'on-disk.db');
      const durable = inMemory ? prepareRamDb({ dbPath, ramDir: t.ram, log: {} }).durable : null;
      const db = openDb(dbPath, { checkpoints: !inMemory });
      db.exec('CREATE TABLE r (id INTEGER PRIMARY KEY, v BLOB)');
      const sync = createWalSync({ db, durable, log: {} });
      await sync.stats();
      const w = sync.worker();
      const end = new Promise((r) => w.once('exit', (code, signal) => r(signal)));
      await sync.stop();
      assert.equal(await end, 'SIGKILL', 'it ended through process.exit, which can wait for ever');
      db.close();
    }
  } finally {
    t.done();
  }
});

test('the live copy made from the one on disk needs no comparing', { timeout: LIMIT }, () => {
  const t = dirs();
  try {
    const a = life(t, { rows: 100 });
    fs.rmSync(t.ram, { recursive: true }); // the machine restarted
    prepareRamDb({ dbPath: t.dbPath, ramDir: t.ram, log: {} });
    const b = life(t, { first: 30 });
    assert.equal(b.stats.rebuilds, 0, JSON.stringify(b.stats));
    assert.equal(b.sum.n, a.sum.n + 30);
    assert.deepEqual(afterPowerCut(t), b.sum);
  } finally {
    t.done();
  }
});
