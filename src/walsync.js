// The app's thread no longer waits on the disk for database checkpoints and syncs.
// better-sqlite3 builds SQLite with WAL commits at synchronous NORMAL (no fsync per commit), and with
// the default wal_autocheckpoint the committing call itself ran a checkpoint every 1,000 pages: copy
// the WAL into the database, fsync both, and on the next write sync the restarted WAL's header. All of
// that ran on the one thread that serves every page, live stream and MCP call. On a shared host the
// database shares its ext4 journal with everything else on the root disk (other apps' test databases,
// builds, backups), so when that disk is busy a write or sync on the app's thread could wait 1-1.5 s in
// the kernel for the journal (pwrite64 of the WAL in wait_transaction_locked, 24 ms of CPU in
// 1.5 s). And nothing made a commit durable before the next checkpoint: a power cut could lose minutes.
//
// Now the app's connection commits at NORMAL (explicitly) and never checkpoints itself. A small process
// beside the app (walsyncworker.js, which says why it isn't a thread), with its own connection:
// - makes each commit durable within a moment: when the WAL changed it fdatasyncs it (every SYNC_MS),
//   so a power cut loses at most the last fraction of a second; an app crash or restart loses nothing
//   (the data is already in the kernel's cache);
// - checkpoints when the WAL holds CHECKPOINT_PAGES pages not yet copied back (SQLite's own default
//   point), reading that from the WAL index (sqlite.org/walformat.html) rather than checkpointing on a
//   timer: each completed checkpoint makes the next writer start the WAL again, and that restart syncs
//   the WAL header on the writer's thread, so it should happen as rarely as before.
// After a completed checkpoint the app's next write starts the WAL again and, with journal_size_limit 0
// (db.js), cuts it back, so writes append to fresh space and never wait on a disk read.
// If the worker can't run (or stops), the app's connection goes back to checkpointing itself.
//
// With the database in memory (DB_RAM_DIR, ramdb.js) the worker also keeps the durable copy on disk:
// see walsyncworker.js. Then a worker that stops is started again instead.
// An in-process ':memory:' database (tests) has nothing to sync and is left alone.
import fs from 'node:fs';
import os from 'node:os';
import { fork } from 'node:child_process'; // once, as the app starts, while it is small

export const SYNC_MS = 200;
export const CHECKPOINT_PAGES = 1000;

// Pages in the WAL not yet copied into the database, from the first 136 bytes of the -shm file:
// mxFrame (last valid frame) at 16, nBackfill (frames already checkpointed) at 96, native byte order.
export function walBacklog(buf, little = os.endianness() === 'LE') {
  if (!buf || buf.length < 100) return 0;
  const u32 = (o) => (little ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  const mx = u32(16);
  const done = u32(96);
  return mx > done ? mx - done : 0;
}

export function createWalSync({ db, log = console, syncMs = SYNC_MS, checkpointPages = CHECKPOINT_PAGES, durable = null }) {
  const noop = { stop: async () => {}, stats: async () => null, active: false };
  if (db.memory) return noop;
  if (String(db.pragma('journal_mode', { simple: true })).toLowerCase() !== 'wal') return noop;
  // The real file: with the database in memory (ramdb.js) the path the app opened is a link to it, and
  // SQLite keeps the -wal and -shm beside the real file.
  const file = fs.realpathSync(db.name);
  let worker = null;
  let stopping = false;
  let fellBack = false;
  let restarts = 0;
  let seq = 0;
  const waiting = new Map();
  const answerAll = () => {
    for (const w of waiting.values()) w(null);
    waiting.clear();
  };
  const ended = (why) => {
    if (stopping || fellBack) return;
    answerAll();
    if (durable) {
      // Database in memory: commits are durable only through the worker, so it is started again (it
      // makes the durable copy afresh). The app's connection must never checkpoint here: a WAL started
      // again past frames not yet copied would lose them from the durable copy.
      const wait = Math.min(60000, 1000 * 2 ** Math.min(restarts, 6));
      restarts++;
      log.error?.(`wal sync worker stopped (${why}): started again in ${wait / 1000} s; commits since are not on disk until then`);
      worker = null;
      setTimeout(() => !stopping && start(), wait).unref?.();
      return;
    }
    fellBack = true;
    // The worker is gone: the app's own connection checkpoints again (as SQLite does by default).
    try {
      db.pragma(`wal_autocheckpoint = ${checkpointPages}`);
    } catch {
      // database already closed
    }
    log.error?.(`wal sync worker stopped (${why}): the app's thread checkpoints the database again`);
  };
  const start = () => {
    const w = fork(new URL('./walsyncworker.js', import.meta.url), [JSON.stringify({ file, syncMs, checkpointPages, durable })], { execArgv: ['--max-old-space-size=64'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const idle = () => {
      w.unref();
      w.channel?.unref();
    };
    let gone = false;
    const end = (why) => {
      if (gone) return;
      gone = true;
      if (worker === w) ended(why);
    };
    w.on('message', (m) => {
      if (m.type === 'error') log.error?.(`wal sync: ${m.message}`);
      if (m.type === 'stats') {
        const cb = waiting.get(m.id);
        waiting.delete(m.id);
        cb?.(m.stats);
      }
    });
    w.on('error', (e) => end(e.message));
    w.on('exit', (code, signal) => end(`exit ${signal || code}`));
    idle();
    worker = w;
  };
  start();
  // Only once the worker is running does the app's connection stop syncing and checkpointing itself.
  db.pragma('synchronous = NORMAL');
  db.pragma('wal_autocheckpoint = 0');
  return {
    active: true,
    // The running process, or null (tests and diagnostics).
    worker: () => worker,
    // What the worker has done: syncs, checkpoints, the WAL change it last made durable (and with the
    // database in memory, how far the durable copy goes). Null while no worker is running.
    stats: () => new Promise((resolve) => {
      if (stopping || fellBack || !worker) return resolve(null);
      const id = ++seq;
      const w = worker;
      // Held open while a caller waits for the answer (the process is otherwise unref'd).
      w.ref();
      w.channel?.ref();
      waiting.set(id, (s) => {
        if (!waiting.size) {
          w.unref();
          w.channel?.unref();
        }
        resolve(s);
      });
      if (w.connected) w.send({ type: 'stats', id }, () => {}); // one that has ended answers null (ended)
    }),
    // Before the app's connection closes (that close checkpoints and removes the WAL as the last one).
    stop: () => new Promise((resolve) => {
      if (stopping) return resolve();
      stopping = true;
      const w = worker;
      if (!w) return resolve();
      if (w.exitCode !== null || w.signalCode !== null) return resolve();
      const t = setTimeout(() => w.kill('SIGKILL'), 5000);
      w.ref();
      w.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
      if (w.connected) w.send({ type: 'stop' }, () => {});
    }),
  };
}
