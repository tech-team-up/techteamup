// The app's database pages stay in the app's own memory, so a busy host can't make a read wait on
// the disk.
//
// Every page SQLite needs comes from its own page cache, else a pread64 of the file, served from the
// host's page cache or, when the host has dropped that page, from the disk. better-sqlite3's default
// cache is 16 MB; the database is ~630 MB and the app's work touches pages all over it (tasks and their
// two text indexes through the triggers on every task update, runs, task_runs, projects, the token
// ledger). So most pages lived only in the host's cache, and a shared host drops those whenever its test
// suites, builds and swap need the memory (load 20-36, swap full, IO pressure 10-25%). A plain point
// statement then waited 1-3 s on the disk on the app's one thread: an UPDATE of one task by id, a task
// search, a project count (24 s at worst).
//
// Now:
// - the cache is sized to hold the whole database with room to grow (cacheBudget), bounded so a far
//   larger database can't take the host's memory; pages in the app's own memory aren't part of the
//   host's file cache, so the host dropping that cache doesn't touch them;
// - memory-mapped I/O stays off: SQLite would read mapped pages straight from the host's cache instead
//   of copying them into its own, which is exactly the cache the host drops;
// - after start warmDb fills that cache table by table: a worker thread with its own connection reads
//   each table or index from the disk into the host's cache (off the app's thread), then the app's
//   connection pulls that same object into its own cache straight away, while it is certainly in the
//   host's cache. Measured on a copy at load 21: all 209 tables and indexes take 271 ms of the app's
//   thread from a warm host cache, the largest (the token ledger) 67 ms; pulled cold on the app's thread
//   they took 19 s (9 s for the token ledger alone). Reading the whole file first and pulling after was
//   not enough: on a busy host the file read took 6 s and the host dropped pages again before the pull
//   (the ledger then held the thread 345 ms).
// - long values (overflow pages: briefs, run texts, search text; ~13 MB of 650 MB) are pulled into that
//   cache too: SQLite used to read them straight from the file whatever its cache held, and does so no
//   more (cachedreads.js), so once warm a one-row update reads nothing from the file.
// The app's connection is the only one that writes, so SQLite keeps its cache across commits; the
// checkpoint worker (walsync.js) doesn't change any page's content, and the cache survives it.

import fs from 'node:fs';
import { Worker } from 'node:worker_threads';

export const CACHE_MIN_BYTES = 256 * 2 ** 20;
export const CACHE_MAX_BYTES = 2 * 2 ** 30;
export const CACHE_HEADROOM = 1.5; // room to grow before the next restart sizes it again

// The cache size for a database file of this many bytes, in KiB (SQLite's negative cache_size unit).
export function cacheBudget(bytes) {
  const want = Math.max(CACHE_MIN_BYTES, Math.ceil((Number(bytes) || 0) * CACHE_HEADROOM));
  return Math.ceil(Math.min(CACHE_MAX_BYTES, want) / 1024);
}

// Sizes the connection's cache to its file and keeps memory-mapped reads off. Returns the KiB set.
export function sizeCache(db, file = db.name) {
  let bytes = 0;
  if (!db.memory) {
    try {
      bytes = fs.statSync(file).size;
    } catch {
      // a new database: no file yet
    }
  }
  const kib = cacheBudget(bytes);
  db.pragma(`cache_size = -${kib}`);
  db.pragma('mmap_size = 0');
  return kib;
}

const tick = () => new Promise((r) => setImmediate(r));

// A worker thread that reads one table or index at a time into the host's cache.
function diskReader(file) {
  const worker = new Worker(new URL('./dbwarmworker.js', import.meta.url), { workerData: { file }, resourceLimits: { maxOldGenerationSizeMb: 32 } });
  worker.unref();
  const waiting = new Map();
  let failed = null;
  const fail = (e) => {
    failed = failed || e;
    for (const w of waiting.values()) w.reject(failed);
    waiting.clear();
  };
  worker.on('message', (m) => {
    const w = waiting.get(m.name);
    waiting.delete(m.name);
    if (m.error) w?.reject(new Error(m.error));
    else w?.resolve(m);
  });
  worker.on('error', fail);
  worker.on('exit', (code) => fail(new Error(`warm-up reader stopped (exit ${code})`)));
  return {
    read: (name) => (failed ? Promise.reject(failed) : new Promise((resolve, reject) => {
      waiting.set(name, { resolve, reject });
      worker.postMessage({ name });
    })),
    stop: () => worker.terminate(),
  };
}

const quote = (n) => `"${String(n).replace(/"/g, '""')}"`;
// A read of every byte of every row of a table (CAST AS BLOB: LENGTH alone reads only the header).
export function payloadSql(db, table) {
  const cols = db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table).map((c) => `LENGTH(CAST(${quote(c.name)} AS BLOB))`);
  return `SELECT SUM(${cols.join(' + ') || '0'}) AS n FROM ${quote(table)}`;
}

// Pulls every table and index into the connection's own cache, one per tick, up to what the cache
// holds. Never throws: a stopped app or a closed database just ends it. Resolves to what it did.
export async function warmDb(db, { file = db.name, isStopped = () => false, log = console } = {}) {
  const out = { objects: 0, pages: 0, diskMs: 0, warmMs: 0, slowest: null, skipped: '' };
  if (db.memory) return { ...out, skipped: 'in memory' };
  let reader = null;
  const stopped = () => isStopped() || !db.open;
  try {
    const pageSize = db.pragma('page_size', { simple: true });
    const room = Math.floor((-db.pragma('cache_size', { simple: true }) * 1024) / pageSize);
    // (Statements are shared by their SQL in openDb, so no pluck(): it would change them for others.)
    const names = ['sqlite_schema', ...db.prepare('SELECT name FROM sqlite_schema WHERE rootpage > 0 ORDER BY rowid').all().map((r) => r.name)];
    const pull = db.prepare('SELECT COUNT(*) AS n FROM dbstat WHERE name = ?');
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND rootpage > 0").all().map((r) => r.name));
    reader = diskReader(file);
    for (const name of names) {
      if (stopped()) return { ...out, skipped: 'stopped' };
      const disk = await reader.read(name);
      out.diskMs += disk.ms;
      if (stopped()) return { ...out, skipped: 'stopped' };
      const t0 = performance.now();
      const pages = pull.get(name).n;
      // dbstat walks a long value's overflow pages without keeping them, and reading a task's status
      // means walking its brief's: read every column's whole value of a table that has any.
      if (disk.overflow > 0 && tables.has(name)) db.prepare(payloadSql(db, name)).get();
      const ms = performance.now() - t0;
      out.warmMs += ms;
      out.objects++;
      out.pages += pages;
      if (!out.slowest || ms > out.slowest.ms) out.slowest = { name, ms: Math.round(ms), pages };
      if (out.pages >= room) return { ...out, warmMs: Math.round(out.warmMs), diskMs: Math.round(out.diskMs), skipped: 'cache full' };
      await tick();
    }
    return { ...out, warmMs: Math.round(out.warmMs), diskMs: Math.round(out.diskMs) };
  } catch (e) {
    if (stopped()) return { ...out, skipped: 'stopped' };
    log.error?.(`database warm-up: ${e?.message || e}`);
    return { ...out, warmMs: Math.round(out.warmMs), diskMs: Math.round(out.diskMs), skipped: `error: ${e?.message || e}` };
  } finally {
    await reader?.stop();
  }
}
