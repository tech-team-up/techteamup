// Every page SQLite reads comes from the app's own cache, long values included.
//
// SQLite reads the overflow pages of long values (a task's brief, context or result, a run's text)
// straight from the database file whenever its cache holds no unwritten change: in every read, and at
// the start of every write, before anything is changed. That shortcut (SQLITE_DIRECT_OVERFLOW_READ)
// is on in SQLite by default and in better-sqlite3's prebuilt binaries, and it skips the page cache
// even when the page is in it. So however big the app's own cache (dbcache.js), a long value came
// from the host's file cache, or from the disk once a busy host had dropped it: reading one task
// re-read its brief from the file (~4 reads per task update; 846 reads on every pass over the tasks'
// long values with a 1 GB cache), and a one-row task update waited 1-4 s on the disk on the app's one
// thread whenever the host was short of memory (swap full, IO pressure 13-50%).
//
// SQLite takes that shortcut only when the file layer says it may read part of a page
// (SQLITE_IOCAP_SUBPAGE_READ). native/cachedreads.c is a loadable extension that registers, as the
// default, a file layer that is the system's own except that it doesn't say so; nothing else in
// SQLite looks at that flag. Then long values are read like every other page, through the cache, and
// the warm-up puts them there with the rest (2 reads instead of 846 on the second pass).
//
// It is compiled from source with the system C compiler the first time it is needed (or when the
// source is newer), into build/ (one small file, well under a second; the container image builds it
// in a separate stage), and loaded once per process before the app opens its database: every
// connection opened after that, worker threads included, uses it. An install without a compiler
// (the standard install needs none) runs as stock SQLite and says so once (cachedReads(): missing);
// a compiler that fails, or a build that won't load, is an error.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
export const EXT_SOURCE = path.join(ROOT, 'native', 'cachedreads.c');
export const EXT_ENTRY = 'sqlite3_cachedreads_init';
const SUFFIX = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
export const EXT_FILE = path.join(ROOT, 'build', `cachedreads.${SUFFIX}`);

// SQLite's extension header, from the copy of SQLite better-sqlite3 is built with.
function sqliteHeaders() {
  const pkg = createRequire(import.meta.url).resolve('better-sqlite3/package.json');
  return path.join(path.dirname(pkg), 'deps', 'sqlite3');
}

// The extension, compiled if it is missing or older than its source. Compiled to a temporary name and
// renamed, so several processes starting at once (the test files) never load a half-written file. A
// build that is there but can't be redone (no compiler, a read-only install) is used as it is.
export function buildCachedReads({ out = EXT_FILE, cc = process.env.CC || 'cc' } = {}) {
  let built = null;
  try {
    built = fs.statSync(out);
  } catch {
    // not built yet
  }
  let src = null;
  try {
    src = fs.statSync(EXT_SOURCE);
  } catch {
    // an install without the source: only a ready-made build can be used
  }
  if (built && (!src || built.mtimeMs >= src.mtimeMs)) return out;
  if (!src) throw Object.assign(new Error(`no ${path.relative(ROOT, EXT_SOURCE)} to build from`), { missing: true });
  const tmp = path.join(path.dirname(out), `.cachedreads-${process.pid}-${Date.now()}.${SUFFIX}`);
  const flags = process.platform === 'darwin' ? ['-dynamiclib', '-undefined', 'dynamic_lookup'] : ['-shared', '-fPIC'];
  try {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    execFileSync(cc, ['-O2', ...flags, '-I', sqliteHeaders(), '-o', tmp, EXT_SOURCE], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 60_000 });
    fs.renameSync(tmp, out);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    if (built) return out;
    if (e.code === 'ENOENT') throw Object.assign(new Error(`no C compiler (${cc}) to build ${path.relative(ROOT, EXT_SOURCE)}`, { cause: e }), { missing: true });
    const why = String(e.stderr || e.message || e).trim().split('\n').slice(-3).join(' ');
    throw new Error(`could not build ${path.relative(ROOT, EXT_SOURCE)} with ${cc}: ${why}`, { cause: e });
  }
  return out;
}

let state = null;

// Loads the extension into this process (once). Database = better-sqlite3's class. Never throws:
// returns { active, file }, or { active: false, missing, reason } (missing: this install can't build
// it, as designed; otherwise something is wrong).
export function useCachedReads(Database) {
  if (state) return state;
  try {
    if (process.platform === 'win32') throw Object.assign(new Error('not built on Windows'), { missing: true });
    const file = buildCachedReads();
    const probe = new Database(':memory:');
    try {
      probe.loadExtension(file, EXT_ENTRY);
    } finally {
      probe.close();
    }
    state = { active: true, file };
  } catch (e) {
    state = { active: false, missing: Boolean(e?.missing), reason: String(e?.message || e).replace(os.homedir(), '~') };
  }
  return state;
}

// What useCachedReads found (null before the first database was opened).
export const cachedReads = () => state;
