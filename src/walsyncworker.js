// Worker thread for walsync.js: makes the app's commits durable and checkpoints the WAL, off the app's
// thread. Its own connection to the app's database; its own file handles on the -wal and -shm files.
import fs from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { walBacklog } from './walsync.js';

const { file, syncMs, checkpointPages } = workerData;
const db = new Database(file, { fileMustExist: true });
db.pragma('busy_timeout = 5000');
// A read makes sure the WAL and its index exist before their files are opened below.
db.prepare('SELECT COUNT(*) FROM sqlite_master').get();

const stats = { syncs: 0, checkpoints: 0, synced: '', lastSyncMs: 0, maxSyncMs: 0 };
let walFd = null;
let walIno = null;
let shmFd = null;
let shmIno = null;
let stopped = false;
const shmBuf = Buffer.alloc(136);

// (Re)open a file handle if the file was replaced since (SQLite removes the WAL only when the last
// connection closes, and this one stays open, but a missing file must not stop the thread).
function handle(path, fd, ino) {
  try {
    const st = fs.statSync(path, { bigint: true });
    if (fd !== null && st.ino === ino) return [fd, ino];
    if (fd !== null) fs.closeSync(fd);
    return [fs.openSync(path, 'r'), st.ino];
  } catch {
    if (fd !== null) fs.closeSync(fd);
    return [null, null];
  }
}

function tick() {
  [shmFd, shmIno] = handle(`${file}-shm`, shmFd, shmIno);
  [walFd, walIno] = handle(`${file}-wal`, walFd, walIno);
  if (shmFd === null || walFd === null) return;
  const n = fs.readSync(shmFd, shmBuf, 0, shmBuf.length, 0);
  // Every commit changes the WAL index header (last frame, its checksum, the salts after a restart),
  // both copies of it: a change there means there is something new in the WAL to make durable.
  // (A file's size and modified time can't say so: a rewrite in the same clock tick changes neither.)
  const header = shmBuf.subarray(0, Math.min(n, 96)).toString('hex');
  if (header !== stats.synced) {
    const t0 = performance.now();
    fs.fdatasyncSync(walFd);
    const ms = performance.now() - t0;
    stats.synced = header;
    stats.syncs++;
    stats.lastSyncMs = ms;
    stats.maxSyncMs = Math.max(stats.maxSyncMs, ms);
  }
  if (walBacklog(shmBuf.subarray(0, n)) >= checkpointPages) {
    db.pragma('wal_checkpoint(PASSIVE)');
    stats.checkpoints++;
  }
}

function safeTick() {
  try {
    tick();
  } catch (e) {
    parentPort.postMessage({ type: 'error', message: String(e?.message || e) });
  }
}

function loop() {
  if (stopped) return;
  safeTick();
  setTimeout(loop, syncMs);
}

parentPort.on('message', (m) => {
  if (m.type === 'stats') {
    // Answered after one more pass, so a write made just before asking is counted.
    safeTick();
    parentPort.postMessage({ type: 'stats', id: m.id, stats: { ...stats } });
  }
  if (m.type === 'stop') {
    stopped = true;
    safeTick();
    for (const fd of [walFd, shmFd]) if (fd !== null) fs.closeSync(fd);
    db.close();
    process.exit(0);
  }
});
loop();
