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
// Now the app's connection commits at NORMAL (explicitly) and never checkpoints itself. A worker
// thread with its own connection:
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
// A database in memory (tests) has nothing to sync and is left alone.
import os from 'node:os';
import { Worker } from 'node:worker_threads';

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

export function createWalSync({ db, log = console, syncMs = SYNC_MS, checkpointPages = CHECKPOINT_PAGES }) {
  const noop = { stop: async () => {}, stats: async () => null, active: false };
  if (db.memory) return noop;
  if (String(db.pragma('journal_mode', { simple: true })).toLowerCase() !== 'wal') return noop;
  let worker = null;
  let stopping = false;
  let fellBack = false;
  let seq = 0;
  const waiting = new Map();
  const fallback = (why) => {
    if (stopping || fellBack) return;
    fellBack = true;
    // The worker is gone: the app's own connection checkpoints again (as SQLite does by default).
    try {
      db.pragma(`wal_autocheckpoint = ${checkpointPages}`);
    } catch {
      // database already closed
    }
    log.error?.(`wal sync worker stopped (${why}): the app's thread checkpoints the database again`);
    for (const w of waiting.values()) w(null);
    waiting.clear();
  };
  worker = new Worker(new URL('./walsyncworker.js', import.meta.url), { workerData: { file: db.name, syncMs, checkpointPages }, resourceLimits: { maxOldGenerationSizeMb: 32 } });
  worker.on('message', (m) => {
    if (m.type === 'error') log.error?.(`wal sync: ${m.message}`);
    if (m.type === 'stats') {
      const w = waiting.get(m.id);
      waiting.delete(m.id);
      w?.(m.stats);
    }
  });
  worker.on('error', (e) => fallback(e.message));
  worker.on('exit', (code) => fallback(`exit ${code}`));
  // Only once the worker is running does the app's connection stop syncing and checkpointing itself.
  db.pragma('synchronous = NORMAL');
  db.pragma('wal_autocheckpoint = 0');
  worker.unref();
  return {
    active: true,
    // What the worker has done: syncs, checkpoints, the WAL change it last made durable.
    stats: () => new Promise((resolve) => {
      if (stopping || fellBack) return resolve(null);
      const id = ++seq;
      // Held open while a caller waits for the answer (the worker is otherwise unref'd).
      worker.ref();
      waiting.set(id, (s) => {
        if (!waiting.size) worker.unref();
        resolve(s);
      });
      worker.postMessage({ type: 'stats', id });
    }),
    // Before the app's connection closes (that close checkpoints and removes the WAL as the last one).
    stop: () => new Promise((resolve) => {
      if (stopping) return resolve();
      stopping = true;
      const t = setTimeout(() => worker.terminate().then(resolve, resolve), 2000);
      worker.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
      worker.postMessage({ type: 'stop' });
    }),
  };
}
