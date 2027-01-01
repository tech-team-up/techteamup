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
// Ending this process at any moment, the app's stop included, costs nothing but the time it was away. It
// leaves the live WAL where it is (it ends without closing its connections, as the app does: the last one to
// close folds the WAL in and removes it), and the next one carries on from there, without reading or writing
// the whole database (resume):
// - the durable WAL is of the live WAL's own generation: it carries on after the last frame they share;
// - the live database file is as it was when this process last noted that the durable copy holds all of it
//   (<name>-copied, in memory, see ramdb.js): it starts on the live WAL from its first frame.
// Only the holder of a lock beside the live database writes the durable copy, so a new process waits for one
// left over from the app before, for as long as that takes, and says so.
//
// Otherwise (something else wrote the live database while the app was down) the two are compared, and the
// pages that differ go into the durable WAL with the live WAL's frames after them, as ONE transaction (ownWal):
// until its last frame is on disk, a power cut still finds the durable copy as it was. Only a durable copy
// that is missing or isn't a database is written whole, to a .tmp that a second start carries on with.
// Both are done a few MB at a time, each synced, so a stop never waits for more than that.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { dropCopied, fsyncPath, noteCopied, readCopied } from './ramdb.js';
import { walBacklog } from './walsync.js';

// Starts with the app's own name, so an out-of-memory killer told to leave the app alone (memprotect.js)
// leaves this alone too.
process.title = 'techteamup-wal';
const { file, syncMs, checkpointPages, durable = null } = JSON.parse(process.argv[2]);
const send = (m) => {
  if (process.connected) process.send(m, () => {}); // the app going away is seen as 'disconnect'
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A service manager signals every process of a service when it stops it. The app says when this one is
// done (SIGUSR2, a message, or by ending): ended by the signal, the last commits would not be on disk.
for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => {});
let stopping = false;
// The end, once everything is on disk. Not process.exit: that waits for Node's own threads, and one compiling a
// piece of this file can itself be waiting for this thread to collect garbage. Then the process never ends and
// keeps its lock, so the next one waits for it and nothing new reaches the disk. The kernel frees all there is.
const leave = () => process.kill(process.pid, 'SIGKILL');
let stop = leave; // nothing begun yet
process.on('SIGUSR2', () => stop());
process.on('disconnect', () => stop());

// One writer of the durable copy at a time (an empty database beside the live one; its lock goes with the
// process, however that ends). One left over from the app before can be held by a busy disk for minutes.
if (durable) {
  const only = new Database(`${file}-copying`, { timeout: 0 });
  for (let told = false; ; told = true) {
    try {
      only.pragma('journal_mode = MEMORY');
      only.exec('BEGIN EXCLUSIVE');
      break;
    } catch (e) {
      if (!String(e.code).startsWith('SQLITE_BUSY')) throw e;
    }
    if (!told) send({ type: 'state', ready: false, why: 'the copier of the app before this one is still finishing' });
    await sleep(100);
    if (!process.connected) leave(); // the app went before this was listening
  }
  process.on('exit', () => only.open); // kept: collected, it would close and let the lock go
}
const db = new Database(file, { fileMustExist: true });
// Open for as long as this process runs: closing any handle on a file drops the locks SQLite holds on it here.
const liveFd = fs.openSync(file, 'r');
db.pragma('busy_timeout = 5000');
db.pragma('wal_autocheckpoint = 0');
// A read makes sure the WAL and its index exist before their files are opened below.
db.prepare('SELECT COUNT(*) FROM sqlite_master').get();

const stats = { syncs: 0, checkpoints: 0, synced: '', lastSyncMs: 0, maxSyncMs: 0, mirror: !!durable, resumed: '', rebuilds: 0, rebuildMs: 0, rebuildPages: 0, rebuildCopied: false, generations: 0, frames: 0 };
let walFd = null;
let walIno = null;
let shmFd = null;
let shmIno = null;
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
// The live WAL generation being copied: its salt, how many of its frames are copied, how many frames the
// durable WAL then holds, and own = the durable WAL is not a copy of it but one of our own (ownWal).
// null = nothing known: carry on from what is there, or compare.
let gen = null;
let dfd = null; // the durable WAL, open for writing
let unsynced = false; // frames written to it since its last sync
const durableWal = durable && `${durable}-wal`;
const CHUNK = 4 * 2 ** 20;
const STOPPING = Symbol('stopping');
let ready = false;
const setReady = (now, more = {}) => {
  if (now !== ready) send({ type: 'state', ready: now, ...more });
  ready = now;
};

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
  return { mxFrame: little ? shmBuf.readUInt32LE(16) : shmBuf.readUInt32BE(16), page: sz === 1 ? 65536 : sz, salt: Buffer.from(shmBuf.subarray(32, 40)), backfilled: little ? shmBuf.readUInt32LE(96) : shmBuf.readUInt32BE(96) };
}

function closeDurableWal() {
  if (dfd !== null) {
    if (unsynced) synced(dfd);
    fs.closeSync(dfd);
  }
  unsynced = false;
  dfd = null;
}

function forget() {
  gen = null;
  dropCopied(file);
}
// The live database file as it is now holds nothing the durable copy hasn't got. True whenever a pin is held,
// since a checkpoint can't pass it; noted where that is of use to the next process.
const note = () => noteCopied(file, durable, { frames: gen.count });

function openDurableWal() {
  closeDurableWal();
  dfd = fs.openSync(durableWal, 'w', 0o600); // readable by this user only, like the database (filemodes.js)
  fs.fchmodSync(dfd, 0o600);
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
      forget();
      return false;
    }
    return !d.pragma('wal_checkpoint(TRUNCATE)')[0]?.busy;
  } finally {
    d.close();
  }
}

// A WAL written here rather than copied (sqlite.org/fileformat2.html#walformat), for a transaction the live
// database never made: what it takes to bring the durable copy level. Frames given while it is `open` are not
// yet a commit, so SQLite's recovery ignores them all until the one that closes it.
function ownWal(page) {
  const head = Buffer.alloc(32);
  head.writeUInt32BE(little ? 0x377f0682 : 0x377f0683, 0); // checksums in this machine's byte order
  head.writeUInt32BE(3007000, 4);
  head.writeUInt32BE(page, 8);
  crypto.randomFillSync(head, 16, 8);
  let a = 0;
  let b = 0;
  const sum = (buf, from, to) => {
    const w = new Int32Array(buf.buffer, buf.byteOffset + from, (to - from) / 4);
    for (let i = 0; i < w.length; i += 2) {
      a = (a + w[i] + b) | 0;
      b = (b + w[i + 1] + a) | 0;
    }
  };
  const putSum = (buf, at) => {
    buf.writeInt32BE(a, at);
    buf.writeInt32BE(b, at + 4);
  };
  sum(head, 0, 24);
  putSum(head, 24);
  const size = 24 + page;
  return {
    head,
    open: true,
    count: 0,
    // One frame: the page's number, the database's size in pages when it ends a transaction (else 0), the page.
    frame(number, commit, data) {
      const f = Buffer.alloc(size); // never from Buffer's pool, so its words can be read as numbers
      f.writeUInt32BE(number, 0);
      f.writeUInt32BE(commit, 4);
      head.copy(f, 8, 16, 24);
      data.copy(f, 24);
      sum(f, 0, 8);
      sum(f, 24, size);
      putSum(f, 16);
      this.count++;
      return f;
    },
  };
}

const syncFd = (fd) => new Promise((resolve, reject) => {
  const t0 = performance.now();
  fs.fdatasync(fd, (e) => {
    const ms = performance.now() - t0;
    stats.syncs++;
    stats.lastSyncMs = ms;
    stats.maxSyncMs = Math.max(stats.maxSyncMs, ms);
    if (e) reject(e);
    else resolve();
  });
});
const readChunk = (fd, buf, at) => new Promise((resolve, reject) => {
  fs.read(fd, buf, 0, buf.length, at, (e, n) => (e ? reject(e) : resolve(n)));
});
const goOn = () => {
  if (stopping) throw STOPPING;
};

// The page size in an open database file's header, 0 for anything that isn't a database.
function pageSize(fd) {
  const b = Buffer.alloc(100);
  if (fs.readSync(fd, b, 0, 100, 0) < 100 || b.toString('latin1', 0, 16) !== 'SQLite format 3\0') return 0;
  return b.readUInt16BE(16) === 1 ? 65536 : b.readUInt16BE(16);
}
function durablePageSize() {
  if (!fs.existsSync(durable)) return 0;
  const fd = fs.openSync(durable, 'r');
  try {
    return pageSize(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// Goes through the live database file beside another, a few MB at a time, calling differs(at, live bytes,
// theirs) for each stretch that isn't the same. Resolves to the live file's size.
async function beside(otherFd, differs) {
  const { size } = fs.fstatSync(liveFd);
  const mine = Buffer.alloc(CHUNK);
  const theirs = Buffer.alloc(CHUNK);
  for (let at = 0; at < size; at += CHUNK) {
    goOn();
    const n = fs.readSync(liveFd, mine, 0, Math.min(CHUNK, size - at), at);
    const m = await readChunk(otherFd, theirs, at);
    if (m < n || !mine.subarray(0, n).equals(theirs.subarray(0, n))) await differs(at, mine.subarray(0, n), theirs.subarray(0, m));
  }
  goOn();
  return size;
}

// The live database file as it is under a pin, in place of a durable copy that is missing or no database.
// What an earlier start put in the .tmp is read, and only what differs is written.
async function copyWhole() {
  const tmp = `${durable}.tmp`;
  const fd = fs.openSync(tmp, fs.constants.O_RDWR | fs.constants.O_CREAT, 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    const size = await beside(fd, async (at, bytes) => {
      fs.writeSync(fd, bytes, 0, bytes.length, at);
      await syncFd(fd);
    });
    fs.ftruncateSync(fd, size);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  for (const s of ['-wal', '-shm']) fs.rmSync(durable + s, { force: true });
  fs.renameSync(tmp, durable);
  fsyncPath(path.dirname(durable));
}

// The live WAL from its first frame, onto a durable copy that may hold some of it already. Copied as it is, a
// power cut part way would find those older frames played over newer pages, so it all goes in as one.
function replay(h) {
  gen = { salt: null, frames: 0, count: 0, own: h.mxFrame > 0 ? beginOwn(h.page) : null };
}

function beginOwn(page) {
  openDurableWal();
  const own = ownWal(page);
  fs.writeSync(dfd, own.head, 0, 32, 0);
  unsynced = true;
  return own;
}

// Brings the durable copy level with a live database it can't carry on from: the pages that differ, then (the
// step after this) the live WAL's frames, all one transaction. Pages a checkpoint was copying into the file
// while it was read are all in that WAL.
async function rebuild() {
  const t0 = performance.now();
  dropCopied(file);
  const page = pageSize(liveFd);
  if (!page) throw new Error('live database has no header yet');
  if (held < 0) {
    pin(0);
    held = 0;
  }
  let usable = durablePageSize() === page;
  try {
    if (usable && !settleDurable()) throw new Error(`${durable} is in use by another program`);
  } catch (e) {
    if (!/^SQLITE_(NOTADB|CORRUPT)/.test(e.code)) throw e;
    usable = false;
  }
  if (!usable) await copyWhole();
  const own = beginOwn(page);
  let pages = 0;
  if (usable) {
    const fd = fs.openSync(durable, 'r');
    try {
      await beside(fd, async (at, mine, theirs) => {
        const out = [];
        for (let o = 0; o < mine.length; o += page) {
          const one = mine.subarray(o, o + page);
          if (!one.equals(theirs.subarray(o, o + page))) out.push(own.frame((at + o) / page + 1, 0, one));
        }
        fs.writeSync(dfd, Buffer.concat(out), 0, out.length * (24 + page), 32 + pages * (24 + page));
        pages += out.length;
        await syncFd(dfd);
      });
    } finally {
      fs.closeSync(fd);
    }
  }
  // Nothing differs and nothing of the live WAL is in the file yet: that WAL follows on from the durable copy.
  if (usable && !pages && indexHeader()?.backfilled === 0) gen = { salt: null, frames: 0, count: 0, own: null };
  else gen = { salt: null, frames: 0, count: pages, own };
  stats.rebuilds++;
  stats.rebuildPages = pages;
  stats.rebuildCopied = !usable;
  stats.rebuildMs = Math.round(performance.now() - t0);
  return usable ? `compared with the one in memory, ${pages} pages differed` : 'written whole';
}

// Carries on from where the process before this one was. How it did, or '' when it can't tell.
function resume() {
  closeDurableWal();
  if (held < 0) {
    pin(0);
    held = 0;
  }
  const h = indexHeader();
  if (!h || durablePageSize() !== pageSize(liveFd)) return '';
  const copied = readCopied(file, durable);
  if (h.mxFrame > 0) {
    const shared = sharedFrames(h);
    if (shared >= 0) {
      dfd = fs.openSync(durableWal, 'r+');
      fs.ftruncateSync(dfd, shared ? 32 + shared * (24 + h.page) : 0);
      unsynced = true;
      gen = { salt: h.salt, frames: shared, count: shared, own: null };
      return 'carried on';
    }
  }
  if (!copied) return '';
  if (!settleDurable(copied.frames)) {
    if (readCopied(file, durable)) throw new Error(`${durable} is in use by another program`);
    return '';
  }
  replay(h);
  return 'carried on';
}

// How many frames the durable WAL and the live one share from the start, -1 when it is of another generation.
function sharedFrames(h) {
  let fd = null;
  try {
    fd = fs.openSync(durableWal, 'r');
    const frame = 24 + h.page;
    const a = Buffer.alloc(32);
    const b = Buffer.alloc(32);
    if (fs.readSync(fd, a, 0, 32, 0) < 32 || fs.readSync(walFd, b, 0, 32, 0) < 32 || !a.equals(b) || !a.subarray(16, 24).equals(h.salt)) return -1;
    const x = Buffer.alloc(frame);
    const y = Buffer.alloc(frame);
    for (let n = 0; n < h.mxFrame; n++) {
      const at = 32 + n * frame;
      if (fs.readSync(fd, x, 0, frame, at) < frame || fs.readSync(walFd, y, 0, frame, at) < frame || !x.equals(y)) return n;
    }
    return h.mxFrame;
  } catch (e) {
    if (e.code === 'ENOENT') return -1;
    throw e;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

// Copies the committed live WAL frames not yet in the durable WAL. True when the durable WAL then holds
// every frame up to the end read (so the new pin, taken before that read, may replace the old one).
function copyFrames() {
  const h = indexHeader();
  if (!h) return false;
  if (dfd !== null && fs.fstatSync(dfd).nlink === 0) {
    // Another program closed the durable copy last, which removed the WAL file, folded in only as far as that
    // program knew of it. The live WAL is copied again from its start, if it is still the one that was in
    // there: the rest of an earlier one, or of a WAL of our own, is in no other WAL.
    closeDurableWal();
    if (gen.own || !gen.salt?.equals(h.salt)) {
      forget();
      return false;
    }
    replay(h);
  }
  if (gen.own?.open) gen.salt = h.salt; // whichever generation follows the pages compared
  else if (!gen.salt || !h.salt.equals(gen.salt)) {
    // The live WAL started again: everything in the old one is in the durable WAL; fold it in first.
    if (gen.salt) {
      if (!settleDurable(gen.count)) return false;
      gen.count = 0;
      note();
    }
    openDurableWal();
    gen = { salt: h.salt, frames: 0, count: 0, own: null };
    stats.generations++;
  }
  const { own } = gen;
  if (h.mxFrame <= gen.frames && !own?.open) return true;
  const frame = 24 + h.page;
  if (gen.frames === 0 && h.mxFrame > 0) {
    // Only this generation's header.
    const head = Buffer.alloc(32);
    if (fs.readSync(walFd, head, 0, 32, 0) !== 32 || !head.subarray(16, 24).equals(h.salt) || head.readUInt32BE(8) !== h.page) return false;
    if (!own) fs.writeSync(dfd, head, 0, 32, 0);
  }
  // Half a transaction of our own can't be added to later: start over.
  const no = () => {
    if (own) forget();
    return false;
  };
  const most = Math.max(1, Math.floor(CHUNK / frame));
  for (let n = gen.frames; n < h.mxFrame; ) {
    const take = Math.min(most, h.mxFrame - n);
    let buf = Buffer.alloc(take * frame);
    if (fs.readSync(walFd, buf, 0, buf.length, 32 + n * frame) !== buf.length) return no();
    for (let o = 0; o < buf.length; o += frame) if (!buf.subarray(o + 8, o + 16).equals(h.salt)) return no();
    if (own) {
      const out = [];
      for (let i = 0; i < take; i++) {
        const f = buf.subarray(i * frame, (i + 1) * frame);
        const last = n + i + 1 === h.mxFrame;
        out.push(own.frame(f.readUInt32BE(0), own.open && !last ? 0 : f.readUInt32BE(4), f.subarray(24)));
      }
      buf = Buffer.concat(out);
    }
    fs.writeSync(dfd, buf, 0, buf.length, 32 + gen.count * frame);
    unsynced = true;
    n += take;
    gen.frames = n;
    gen.count += take;
  }
  if (own?.open) {
    if (!h.mxFrame) {
      // An empty live WAL: its database file is all there is, and its first page ends the transaction.
      const first = Buffer.alloc(h.page);
      const { size } = fs.fstatSync(liveFd);
      fs.readSync(liveFd, first, 0, h.page, 0);
      fs.writeSync(dfd, own.frame(1, size / h.page, first), 0, frame, 32 + gen.count * frame);
      unsynced = true;
      gen.count++;
    }
    own.open = false;
  }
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

async function mirrorTick() {
  if (!openFiles()) return;
  let how = '';
  const t0 = performance.now();
  if (!gen) {
    how = resume();
    if (!how) {
      setReady(false);
      send({ type: 'state', ready: false, why: 'the copy on disk is being compared with the one in memory' });
      how = await rebuild();
    } else stats.resumed = how;
  }
  let level = step();
  // A checkpoint, once begun, is carried on every pass until the WAL is all copied back, so the WAL
  // can start again (copying back stops at the pin, so a commit made meanwhile leaves a few frames).
  // With a durable WAL of our own (ownWal) one is always due: the next live WAL is copied as it is again.
  const n = fs.readSync(shmFd, shmBuf, 0, shmBuf.length, 0);
  const backlog = walBacklog(shmBuf.subarray(0, n));
  const begun = n >= 100 && (little ? shmBuf.readUInt32LE(96) : shmBuf.readUInt32BE(96)) > 0;
  if (!stopping && (backlog >= checkpointPages || ((begun || gen?.own) && backlog > 0))) {
    db.pragma('wal_checkpoint(PASSIVE)');
    stats.checkpoints++;
    // All copied back: a new pin now sees only the database file, and with the old pin gone the
    // app's next commit starts the WAL again (a pin still reading the WAL would stop that).
    const m = fs.readSync(shmFd, shmBuf, 0, shmBuf.length, 0);
    if (walBacklog(shmBuf.subarray(0, m)) === 0) {
      level = step();
      if (gen && level) note();
    }
  }
  // Made durable after the pin moved on (a power cut loses memory too, and SQLite's recovery of the
  // durable WAL takes its frames only up to the first one not fully written).
  if (unsynced) {
    synced(dfd);
    unsynced = false;
  }
  if (how && level) fs.rmSync(`${durable}.tmp`, { force: true }); // a whole copy begun once and no longer needed
  if (level && gen) setReady(true, { how, ms: Math.round(performance.now() - t0) });
  else if (!gen) setReady(false);
  return level;
}

let failing = ''; // said once, not on every pass
async function tick() {
  try {
    const done = durable ? await mirrorTick() : diskTick();
    failing = '';
    return done;
  } catch (e) {
    const message = String(e?.message || e);
    if (e !== STOPPING && message !== failing) send({ type: 'error', message });
    if (e !== STOPPING) failing = message;
    return false;
  }
}
// One pass at a time, whoever asks for it.
let last = Promise.resolve();
const pass = () => (last = last.then(tick));

async function loop() {
  if (!process.connected) stop(); // the app went before this was listening
  if (stopping) return;
  await pass();
  setTimeout(loop, syncMs);
}

// A last pass, then the end. With the database in memory nothing is closed (see the top), and a comparison or
// whole copy not finished is left: the durable copy is as it was before it.
stop = async () => {
  if (stopping) return;
  stopping = true;
  await last;
  if (!durable) {
    await tick();
    for (const fd of [walFd, shmFd]) if (fd !== null) fs.closeSync(fd);
    db.close();
    leave();
  }
  // Again when a commit was being written just as its index was read.
  for (let i = 0; i < 20 && gen && !(await tick()); i++) await sleep(20);
  leave();
};

process.on('message', async (m) => {
  if (m.type === 'stats') {
    // Answered after one more pass, so a write made just before asking is counted.
    await pass();
    send({ type: 'stats', id: m.id, stats: { ...stats } });
  }
  if (m.type === 'stop') stop();
});
loop();
