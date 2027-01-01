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
// - on a disk, after start warmDb fills that cache table by table: a worker thread with its own connection
//   reads each table or index from the disk into the host's cache (off the app's thread), then the app's
//   connection pulls that same object into its own cache straight away, while it is certainly in the
//   host's cache. Pulled cold on the app's thread they took 19 s. Reading the whole file first and pulling
//   after was not enough: on a busy host the file read took 6 s and the host dropped pages again before the
//   pull. An object of any size is pulled a stretch at a time (STRETCH_MS), with the thread given back in
//   between: in one go, a token ledger of 79,000 pages held every page for half a second to a second.
// - a database in memory (DB_RAM_DIR, ramdb.js) is not warmed (worthWarming): every page is a copy from
//   memory already. Measured on a copy of 1.4 GB, the first list after a start took 350 ms without the
//   warm-up and 420 ms while it ran, the first task page 50 ms against 115 ms, and everything after was the
//   same, for 3 to 4 s of the app's thread at every start.
// - long values (overflow pages: briefs, run texts, search text; ~13 MB of 650 MB) are pulled into that
//   cache too: SQLite used to read them straight from the file whatever its cache held, and does so no
//   more (cachedreads.js), so once warm a one-row update reads nothing from the file.
// The app's connection is the only one that writes, so SQLite keeps its cache across commits; the
// checkpoint worker (walsync.js) doesn't change any page's content, and the cache survives it.

import fs from 'node:fs';
import path from 'node:path';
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

// Whether the database file really lives in memory (a tmpfs folder). DB_PATH is a link to the live copy when
// DB_RAM_DIR is set, so the folder of the file it points to is what counts.
const TMPFS_MAGIC = 0x01021994;
export function inMemoryFolder(file, statfs = fs.statfsSync) {
  try {
    let real = file;
    try {
      real = fs.realpathSync(file);
    } catch {
      // not made yet: its folder decides
    }
    return statfs(path.dirname(real)).type === TMPFS_MAGIC;
  } catch {
    return false;
  }
}
// Whether filling the app's cache at start saves it anything.
export const worthWarming = (file, statfs) => file !== ':memory:' && !inMemoryFolder(file, statfs);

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
// range: only the rows after one rowid, up to and including another.
export function payloadSql(db, table, { range = false } = {}) {
  const cols = db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table).map((c) => `LENGTH(CAST(${quote(c.name)} AS BLOB))`);
  return `SELECT SUM(${cols.join(' + ') || '0'}) AS n FROM ${quote(table)}${range ? ' NOT INDEXED WHERE rowid > ? AND rowid <= ?' : ''}`;
}

// How long one stretch of the warm-up should hold the app's thread, and the size from which an object is
// pulled in more than one.
const STRETCH_MS = 25;
const WHOLE_PAGES = 2000;
// How many rows to take next, from how long the last ones took (never more than four times as many).
const nextRows = (rows, ms) => Math.max(20, Math.round(rows * Math.min(4, STRETCH_MS / Math.max(ms, 1))));

// Pulls one table or index into the connection's cache. A generator: each step is one stretch of work on
// the app's thread, so whoever runs it decides what happens in between.
function* pullObject(db, { name, type, tbl_name: table, sql }, { pages, overflow }) {
  const long = overflow > 0 && type === 'table';
  const rowids = type === 'table' && !/\bWITHOUT\s+ROWID\b/i.test(sql || '') && name !== 'sqlite_schema';
  // A partial index can't be walked from end to end by name alone: it is pulled whole.
  const walks = type === 'index' && !!sql && !/\bWHERE\b/i.test(sql);
  if (pages > WHOLE_PAGES && rowids) {
    // Skipping over rows reads every page they are on. Long values are read with their rows.
    const skip = db.prepare(`SELECT rowid AS id FROM ${quote(name)} NOT INDEXED WHERE rowid > ? ORDER BY rowid LIMIT 1 OFFSET ?`);
    const last = db.prepare(`SELECT MAX(rowid) AS id FROM ${quote(name)}`).get().id;
    const values = long ? db.prepare(payloadSql(db, name, { range: true })) : null;
    let from = Number.MIN_SAFE_INTEGER;
    for (let rows = 200; last != null && from < last; ) {
      const t0 = performance.now();
      const to = skip.get(from, rows - 1)?.id ?? last;
      values?.get(from, to);
      from = to;
      rows = nextRows(rows, performance.now() - t0);
      yield;
    }
    return;
  }
  if (pages > WHOLE_PAGES && walks) {
    const step = db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM ${quote(table)} INDEXED BY ${quote(name)} LIMIT ? OFFSET ?)`);
    for (let rows = 1000, at = 0; ; ) {
      const t0 = performance.now();
      const { n } = step.get(rows, at);
      at += n;
      if (n < rows) return;
      rows = nextRows(rows, performance.now() - t0);
      yield;
    }
  }
  db.prepare('SELECT COUNT(*) AS n FROM dbstat WHERE name = ?').get(name);
  // dbstat walks a long value's overflow pages without keeping them, and reading a task's status
  // means walking its brief's: read every column's whole value of a table that has any.
  if (long) {
    yield;
    db.prepare(payloadSql(db, name)).get();
  }
}

// Pulls every table and index into the connection's own cache, a stretch per tick, up to what the cache
// holds. Never throws: a stopped app or a closed database just ends it. Resolves to what it did.
export async function warmDb(db, { file = db.name, isStopped = () => false, log = console } = {}) {
  const out = { objects: 0, pages: 0, stretches: 0, diskMs: 0, warmMs: 0, slowest: null, skipped: '' };
  if (db.memory) return { ...out, skipped: 'in memory' };
  let reader = null;
  const stopped = () => isStopped() || !db.open;
  try {
    const pageSize = db.pragma('page_size', { simple: true });
    const room = Math.floor((-db.pragma('cache_size', { simple: true }) * 1024) / pageSize);
    // (Statements are shared by their SQL in openDb, so no pluck(): it would change them for others.)
    const objects = [{ name: 'sqlite_schema', type: 'table' }, ...db.prepare('SELECT name, type, tbl_name, sql FROM sqlite_schema WHERE rootpage > 0 ORDER BY rowid').all()];
    reader = diskReader(file);
    for (const o of objects) {
      if (stopped()) return { ...out, skipped: 'stopped' };
      const disk = await reader.read(o.name);
      out.diskMs += disk.ms;
      if (stopped()) return { ...out, skipped: 'stopped' };
      const pulling = pullObject(db, o, disk);
      for (let done = false; !done; ) {
        const t0 = performance.now();
        done = pulling.next().done;
        const ms = performance.now() - t0;
        out.warmMs += ms;
        out.stretches++;
        if (!out.slowest || ms > out.slowest.ms) out.slowest = { name: o.name, ms: Math.round(ms), pages: disk.pages };
        await tick();
        if (stopped()) return { ...out, skipped: 'stopped' };
      }
      out.objects++;
      out.pages += disk.pages;
      if (out.pages >= room) return { ...out, warmMs: Math.round(out.warmMs), diskMs: Math.round(out.diskMs), skipped: 'cache full' };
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
