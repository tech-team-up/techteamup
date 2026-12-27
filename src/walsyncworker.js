// The process walsync.js starts: makes the app's commits durable and checkpoints the WAL, outside the
// app. Its own connection to the app's database; its own file handles on the -wal and -shm files.
//
// A process, not a thread: SQLite has one lock for the whole process that it holds while it makes or removes
// a database's -shm file, and every write takes it for a moment. With the durable copy opened by a
// thread of the app, a disk that held that open for 1.5 s held the app's next write as long, although the
// app's own database was in memory.
//
// Database on disk: it fdatasyncs the WAL when it changed, and checkpoints when enough is waiting.
//
// Database in memory (ramdb.js; `durable` is the path of the copy on disk): it copies every committed
// WAL frame into durable/<name>-wal, byte for byte, and fdatasyncs that, so the durable copy is an
// ordinary SQLite database and WAL that SQLite's own recovery reads after a power cut. When the live
// WAL starts again (a new header, new salts, after a checkpoint) it first folds the durable WAL into the
// durable database (wal_checkpoint TRUNCATE there), then copies the new WAL from its start.
//
// The copy can never fall behind a checkpoint: no checkpoint by anyone (this process, or a program with
// its own connection) may copy live WAL frames into the live database that are not yet in the durable
// WAL, or a restarted WAL would lose them. SQLite won't checkpoint past the snapshot of an open reader,
// and won't start the WAL again while a reader is using it, so this process always holds a read
// transaction (a "pin") taken BEFORE it last read how far the WAL goes: every frame the pin can see has
// been copied. Each pass takes a new pin first, copies up to the end it then reads, and only then lets
// the old pin go (two connections, so there is never a moment without one); the copy is synced after. A reader that sees only the
// database file (taken when the WAL was all checkpointed) blocks checkpoints entirely, and a WAL that
// starts again under it had nothing left to copy.
//
// Another program may open the durable copy. While it reads, folding in waits. One left open knows only the
// part of the WAL that was there when it looked, so folding in through its index would drop the rest: the
// count is checked, and the copy made afresh when it is short. One that closes last removes the WAL file:
// what the live WAL holds is then written to a new one.
//
// The app stopping any way at all closes the channel to it, and this process then does a last pass and ends. The
// next one waits for that: only the holder of a lock beside the live database writes the durable copy.
//
// On start (and if this process is ever started again) the durable copy is made afresh from the live
// database under a pin, unless it already holds the same bytes: whatever happened while no worker ran
// (a crash, a close), the copy then matches the live database plus the WAL copied after it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { walBacklog } from './walsync.js';

// Starts with the app's own name, so an out-of-memory killer told to leave the app alone (memprotect.js)
// leaves this alone too.
process.title = 'techteamup-wal';
const { file, syncMs, checkpointPages, durable = null } = JSON.parse(process.argv[2]);
const send = (m) => {
  if (process.connected) process.send(m, () => {}); // the app going away is seen as 'disconnect'
};
// A service manager signals every process of a service when it stops it. The app says when this one is
// done: ended by the signal, the last commits would not be on disk.
for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => {});

// One writer of the durable copy at a time (an empty database beside the live one; its lock goes with the
// process, however that ends).
let only = null;
if (durable) {
  only = new Database(`${file}-copying`);
  only.pragma('busy_timeout = 5000');
  only.pragma('journal_mode = MEMORY');
  only.exec('BEGIN EXCLUSIVE');
}
const db = new Database(file, { fileMustExist: true });
db.pragma('busy_timeout = 5000');
db.pragma('wal_autocheckpoint = 0');
// A read makes sure the WAL and its index exist before their files are opened below.
db.prepare('SELECT COUNT(*) FROM sqlite_master').get();

const stats = { syncs: 0, checkpoints: 0, synced: '', lastSyncMs: 0, maxSyncMs: 0, mirror: !!durable, rebuilds: 0, rebuildMs: 0, rebuildCopied: false, generations: 0, frames: 0 };
let walFd = null;
let walIno = null;
let shmFd = null;
let shmIno = null;
let stopped = false;
const shmBuf = Buffer.alloc(136);
const little = os.endianness() === 'LE';

// (Re)open a file handle if the file was replaced since (SQLite removes the WAL only when the last
// connection closes, and this one stays open, but a missing file must not stop the copying).
function handle(p, fd, ino) {
  try {
    const st = fs.statSync(p, { bigint: true });
    if (fd !== null && st.ino === ino) return [fd, ino];
    if (fd !== null) fs.closeSync(fd);
    return [fs.openSync(p, 'r'), st.ino];
  } catch {
    if (fd !== null) fs.closeSync(fd);
    return [null, null];
  }
}

function openFiles() {
  [shmFd, shmIno] = handle(`${file}-shm`, shmFd, shmIno);
  [walFd, walIno] = handle(`${file}-wal`, walFd, walIno);
  return shmFd !== null && walFd !== null;
}

function synced(fd) {
  const t0 = performance.now();
  fs.fdatasyncSync(fd);
  const ms = performance.now() - t0;
  stats.syncs++;
  stats.lastSyncMs = ms;
  stats.maxSyncMs = Math.max(stats.maxSyncMs, ms);
}

function checkpointIfDue() {
  const n = fs.readSync(shmFd, shmBuf, 0, shmBuf.length, 0);
  if (walBacklog(shmBuf.subarray(0, n)) >= checkpointPages) {
    db.pragma('wal_checkpoint(PASSIVE)');
    stats.checkpoints++;
  }
}

// Database on disk.
function diskTick() {
  if (!openFiles()) return;
  const n = fs.readSync(shmFd, shmBuf, 0, shmBuf.length, 0);
  // Every commit changes the WAL index header (last frame, its checksum, the salts after a restart),
  // both copies of it: a change there means there is something new in the WAL to make durable.
  // (A file's size and modified time can't say so: a rewrite in the same clock tick changes neither.)
  const header = shmBuf.subarray(0, Math.min(n, 96)).toString('hex');
  if (header !== stats.synced) {
    synced(walFd);
    stats.synced = header;
  }
  checkpointIfDue();
}

// ---- Database in memory: the durable copy ----

const pins = durable ? [new Database(file, { fileMustExist: true }), new Database(file, { fileMustExist: true })] : [];
for (const p of pins) p.pragma('busy_timeout = 5000');
let held = -1; // index of the pin holding a read transaction, -1 none
let gen = null; // the live WAL generation being copied: { salt, frames }; null = make the copy afresh
let dfd = null; // the durable WAL, open for writing
let unsynced = false; // frames written to it since its last sync
const durableWal = durable && `${durable}-wal`;

function pin(i) {
  pins[i].exec('BEGIN');
  pins[i].prepare('SELECT COUNT(*) FROM sqlite_master').get();
}
function unpin(i) {
  if (pins[i].inTransaction) pins[i].exec('COMMIT');
}

// The WAL index header (sqlite.org/walformat.html): two copies that agree, native byte order.
function indexHeader() {
  const n = fs.readSync(shmFd, shmBuf, 0, shmBuf.length, 0);
  if (n < 136 || shmBuf[12] !== 1 || !shmBuf.subarray(0, 48).equals(shmBuf.subarray(48, 96))) return null;
  const sz = little ? shmBuf.readUInt16LE(14) : shmBuf.readUInt16BE(14);
  return { mxFrame: little ? shmBuf.readUInt32LE(16) : shmBuf.readUInt32BE(16), page: sz === 1 ? 65536 : sz, salt: Buffer.from(shmBuf.subarray(32, 40)) };
}

function closeDurableWal() {
  if (dfd !== null) {
    if (unsynced) synced(dfd);
    fs.closeSync(dfd);
  }
  unsynced = false;
  dfd = null;
}

// Folds the durable WAL into the durable database. False when another program is using it, or when fewer
// than `frames` were folded in (that program's index of the WAL was used, from before the rest was written).
function settleDurable(frames = 0) {
  closeDurableWal();
  if (!fs.existsSync(durable)) return true;
  const d = new Database(durable, { fileMustExist: true });
  try {
    d.pragma('busy_timeout = 5000');
    const all = d.pragma('wal_checkpoint(FULL)')[0];
    if (all?.busy) return false;
    if (all.log < frames) {
      gen = null;
      return false;
    }
    return !d.pragma('wal_checkpoint(TRUNCATE)')[0]?.busy;
  } finally {
    d.close();
  }
}

function fsyncPath(p) {
  const fd = fs.openSync(p, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function sameBytes(a, b) {
  const sa = fs.statSync(a);
  const sb = fs.statSync(b, { throwIfNoEntry: false });
  if (!sb || sa.size !== sb.size) return false;
  const fa = fs.openSync(a, 'r');
  const fb = fs.openSync(b, 'r');
  const ba = Buffer.alloc(1 << 20);
  const bb = Buffer.alloc(1 << 20);
  try {
    for (let off = 0; off < sa.size; off += ba.length) {
      const n = fs.readSync(fa, ba, 0, ba.length, off);
      if (fs.readSync(fb, bb, 0, bb.length, off) !== n || !ba.subarray(0, n).equals(bb.subarray(0, n))) return false;
    }
    return true;
  } finally {
    fs.closeSync(fa);
    fs.closeSync(fb);
  }
}

// A fresh durable copy: the live database file as it is under a pin, plus (next pass) the live WAL
// from its start. Pages a checkpoint is copying into the file while it is read are all in that WAL, so
// replaying the WAL over the copy gives exactly the live database.
function rebuild() {
  const t0 = performance.now();
  if (fs.statSync(file).size < 512) throw new Error('live database has no header yet');
  if (!settleDurable()) throw new Error(`${durable} is in use by another program`);
  if (held < 0) {
    pin(0);
    held = 0;
  }
  const same = sameBytes(file, durable);
  if (!same) {
    const tmp = `${durable}.tmp`;
    fs.copyFileSync(file, tmp);
    fs.chmodSync(tmp, 0o600);
    fsyncPath(tmp);
    for (const s of ['-wal', '-shm']) fs.rmSync(durable + s, { force: true });
    fs.renameSync(tmp, durable);
    fsyncPath(path.dirname(durable));
  }
  gen = { salt: null, frames: 0 };
  stats.rebuilds++;
  stats.rebuildCopied = !same;
  stats.rebuildMs = Math.round(performance.now() - t0);
}

// Copies the committed live WAL frames not yet in the durable WAL. True when the durable WAL then holds
// every frame up to the end read (so the new pin, taken before that read, may replace the old one).
function copyFrames() {
  const h = indexHeader();
  if (!h) return false;
  if (dfd !== null && fs.fstatSync(dfd).nlink === 0) {
    // Another program closed the durable copy last, which folded the WAL in and removed the file.
    closeDurableWal();
    gen = { salt: null, frames: 0 };
  }
  if (!gen.salt || !h.salt.equals(gen.salt)) {
    // The live WAL started again: everything in the old one is in the durable WAL; fold it in first.
    if (gen.salt && !settleDurable(gen.frames)) return false;
    closeDurableWal();
    dfd = fs.openSync(durableWal, 'w', 0o600); // readable by this user only, like the database (filemodes.js)
    fs.fchmodSync(dfd, 0o600);
    gen = { salt: h.salt, frames: 0 };
    stats.generations++;
  }
  if (h.mxFrame <= gen.frames) return true;
  const frame = 24 + h.page;
  const start = gen.frames === 0 ? 0 : 32 + gen.frames * frame;
  const end = 32 + h.mxFrame * frame;
  const buf = Buffer.alloc(end - start);
  if (fs.readSync(walFd, buf, 0, buf.length, start) !== buf.length) return false;
  // Only frames of this generation (their salts match the index), and its header when copied.
  let first = 0;
  if (start === 0) {
    if (!buf.subarray(16, 24).equals(h.salt) || buf.readUInt32BE(8) !== h.page) return false;
    first = 32;
  }
  for (let o = first; o < buf.length; o += frame) if (!buf.subarray(o + 8, o + 16).equals(h.salt)) return false;
  fs.writeSync(dfd, buf, 0, buf.length, start);
  unsynced = true;
  gen.frames = h.mxFrame;
  stats.frames = h.mxFrame;
  return true;
}

// A new pin, the frames it can see copied, then the old pin let go.
function step() {
  const next = held === 0 ? 1 : 0;
  pin(next);
  let ok = false;
  try {
    ok = copyFrames();
  } finally {
    if (ok) {
      if (held >= 0) unpin(held);
      held = next;
    } else unpin(next);
  }
  return ok;
}

function mirrorTick() {
  if (!openFiles()) return;
  if (!gen) rebuild();
  step();
  // A checkpoint, once begun, is carried on every pass until the WAL is all copied back, so the WAL
  // can start again (copying back stops at the pin, so a commit made meanwhile leaves a few frames).
  const n = fs.readSync(shmFd, shmBuf, 0, shmBuf.length, 0);
  const backlog = walBacklog(shmBuf.subarray(0, n));
  const begun = n >= 100 && (little ? shmBuf.readUInt32LE(96) : shmBuf.readUInt32BE(96)) > 0;
  if (backlog >= checkpointPages || (begun && backlog > 0)) {
    db.pragma('wal_checkpoint(PASSIVE)');
    stats.checkpoints++;
    // All copied back: a new pin now sees only the database file, and with the old pin gone the
    // app's next commit starts the WAL again (a pin still reading the WAL would stop that).
    const m = fs.readSync(shmFd, shmBuf, 0, shmBuf.length, 0);
    if (walBacklog(shmBuf.subarray(0, m)) === 0) step();
  }
  // Made durable after the pin moved on (a power cut loses memory too, and SQLite's recovery of the
  // durable WAL takes its frames only up to the first one not fully written).
  if (unsynced) {
    synced(dfd);
    unsynced = false;
  }
}

function safeTick() {
  try {
    if (durable) mirrorTick();
    else diskTick();
  } catch (e) {
    send({ type: 'error', message: String(e?.message || e) });
  }
}

function loop() {
  if (stopped) return;
  safeTick();
  setTimeout(loop, syncMs);
}

function stop() {
  if (stopped) return;
  stopped = true;
  safeTick();
  closeDurableWal();
  for (let i = 0; i < pins.length; i++) {
    unpin(i);
    pins[i].close();
  }
  for (const fd of [walFd, shmFd]) if (fd !== null) fs.closeSync(fd);
  db.close();
  only?.close();
  process.exit(0);
}

process.on('message', (m) => {
  if (m.type === 'stats') {
    // Answered after one more pass, so a write made just before asking is counted.
    safeTick();
    send({ type: 'stats', id: m.id, stats: { ...stats } });
  }
  if (m.type === 'stop') stop();
});
process.on('disconnect', stop);
loop();
