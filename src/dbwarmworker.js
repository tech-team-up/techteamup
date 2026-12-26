// Worker thread for dbcache.js: off the app's thread, with its own connection. It reads one table or
// index at a time, so its pages come off the disk into the host's cache just before the app's
// connection pulls them into its own cache (warmDb).
// Its own SQLite cache is kept small: the pages are wanted in the app's connection, not here.
import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { payloadSql } from './dbcache.js';
import { nameThread } from './memprotect.js';

nameThread('ttu-dbwarm');
const db = new Database(workerData.file, { readonly: true, fileMustExist: true });
db.pragma('busy_timeout = 5000');
db.pragma('cache_size = -2000');
db.pragma('mmap_size = 0');
const read = db.prepare("SELECT COUNT(*) AS n, SUM(pagetype = 'overflow') AS overflow FROM dbstat WHERE name = ?");
const isTable = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND rootpage > 0 AND name = ?");

function warm(name) {
  const t0 = performance.now();
  try {
    const r = read.get(name);
    // dbstat counts overflow pages without reading them: read the values that spill into them.
    if (r.overflow > 0 && isTable.get(name)) db.prepare(payloadSql(db, name)).get();
    parentPort.postMessage({ name, pages: r.n, overflow: r.overflow || 0, ms: performance.now() - t0 });
  } catch (e) {
    parentPort.postMessage({ name, error: String(e?.message || e) });
  }
}

parentPort.on('message', (m) => warm(m.name));
