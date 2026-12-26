// The app's memory, and its database file in the host's file cache, are protected from being taken
// back when the host runs short (Linux with systemd: the unit's slice has MemoryMin=).
//
// Why: the app answers every page and agent call on one thread, and every SQLite read on that thread
// is synchronous. The database lives in SQLite's own cache (dbcache.js), but that cache is empty after
// every restart, and SQLite drops the whole of it whenever another program commits to the file. Each
// page then comes from the host's file cache, or from the disk when the host has dropped it. On a host
// that also runs test suites, builds and databases (swap full, IO pressure 10-36%), the host dropped
// the database file first: only 3% of it was in the host's cache, so one cache drop turned into a
// 75 s freeze (2,000-13,000 page reads off a saturated disk), and every restart into 1-3 s freezes
// while the warm-up read 680 MB from the disk.
//
// MemoryLow= is best effort: under a fast allocation burst the kernel breaches it (lab: 33% of a
// protected copy kept, 83 breaches). MemoryMin= is a hard floor: 100% kept under the same 26 GB burst,
// also when the process that read the file had exited (a restart), which is why the protection sits on
// a slice of its own, not on the service: a restarted service gets a new cgroup, and the pages its last
// run read stay charged to the old one, which the slice still covers.
//
// A cgroup's protection counts only as far as every ancestor's does (memory.min is effective up to the
// smallest value on the way up), so on a host whose user slices have none the unit's setting does
// nothing. protection() reports what is actually in force, and the start-up line says so.

import fs from 'node:fs';
import path from 'node:path';

// The cgroup v2 path of this process ('0::/user.slice/...'), or null (not Linux, or cgroup v1).
export function ownCgroup(read = (f) => fs.readFileSync(f, 'utf8')) {
  try {
    const line = read('/proc/self/cgroup').split('\n').find((l) => l.startsWith('0::'));
    return line ? line.slice(3).trim() : null;
  } catch {
    return null;
  }
}

const num = (s) => {
  const t = String(s ?? '').trim();
  if (t === 'max') return Infinity;
  const n = Number(t);
  return Number.isFinite(n) ? n : 0;
};

// The memory protection really in force for the cgroup at `cg` (bytes): the smallest memory.min on
// the way up from its parent to the top, since a child gets no more than its parent holds. The
// service's own cgroup is left out: with memory_recursiveprot (systemd's default mount) it shares its
// slice's protection without a value of its own. Also returns which level limits it.
export function protection({ cg = ownCgroup(), root = '/sys/fs/cgroup', read = (f) => fs.readFileSync(f, 'utf8') } = {}) {
  if (!cg) return { bytes: 0, limitedBy: null, cgroup: null };
  const parts = cg.split('/').filter(Boolean);
  let bytes = Infinity;
  let limitedBy = null;
  for (let i = parts.length - 1; i >= 1; i--) {
    const dir = parts.slice(0, i).join('/');
    let min;
    try {
      min = num(read(path.join(root, dir, 'memory.min')));
    } catch {
      min = 0; // no memory controller here: nothing protected
    }
    if (min < bytes) {
      bytes = min;
      limitedBy = dir;
    }
  }
  return { bytes: Number.isFinite(bytes) ? bytes : 0, limitedBy, cgroup: cg };
}

// What the app needs kept: its own cache (the SQLite cache budget, in KiB) plus the database file in the
// host's cache, plus room for the rest of the process.
export function protectionNeeded({ cacheKib, fileBytes, processBytes = 512 * 2 ** 20 }) {
  return Math.ceil(cacheKib * 1024 + fileBytes + processBytes);
}

const gb = (b) => `${(b / 2 ** 30).toFixed(1)} GB`;

// One line for the start-up log: what is protected against what is needed, and where it stops.
export function protectionLine({ have, need }) {
  if (have.cgroup === null) return null; // not a cgroup v2 host: nothing to say
  if (have.bytes >= need) return `memory protection: ${gb(have.bytes)} kept for the app and its database (needs ${gb(need)})`;
  const where = have.limitedBy ? ` (${have.limitedBy} has ${gb(have.bytes)})` : '';
  return `memory protection: ${gb(have.bytes)} of the ${gb(need)} the app and its database need${where}: a busy host can push the database out of memory and pages then wait on the disk; see docs/internals.md "Keeping the database in memory"`;
}

// Programs that ask for a huge page (2 MB of memory in one piece: browsers, builds, emulators, language
// runtimes) make the kernel move other programs' pages out of the way. With the kernel's default setting
// the asking program does that itself, on its own priority; on a busy host it is put off the processor
// halfway, and every thread that needs a page it was moving waits until it runs again. The app froze
// 1-2.6 s that way, usually inside a garbage collection. With "defer" the kernel's own thread does it.
// Only root can change it, so the start-up log says so; null when there is nothing to say.
export function hugePageLine(read = (f) => fs.readFileSync(f, 'utf8')) {
  let mode;
  try {
    mode = read('/sys/kernel/mm/transparent_hugepage/defrag').match(/\[([^\]]+)\]/)?.[1];
  } catch {
    return null; // not Linux, or no huge pages
  }
  if (!mode || mode === 'defer' || mode === 'never') return null;
  return `huge pages: this machine lets any program move the app's memory while it waits (transparent_hugepage/defrag is "${mode}"): on a busy machine that can freeze the app for seconds; as root, set it to "defer" (docs/internals.md "Host settings")`;
}

// The name the app's process goes by in ps, top and /proc/<pid>/comm, instead of "node". memory.min
// protects the app from the kernel's own reclaim and OOM killer, but a user-space out-of-memory killer
// (earlyoom, systemd-oomd) ignores it and picks by size and oom_score: on a host whose test runs filled
// 64 GB, earlyoom chose the app (1.5 GB, bigger than each of the 450 MB test processes actually filling
// memory) five times in a row while it warmed its database. Named, it can be put on the killer's avoid
// list (earlyoom --avoid '^techteamup') without protecting every node program on the host. The kernel
// keeps the first 15 characters as the name; the rest keeps the command line findable (src/server.js).
export const PROCESS_TITLE = 'techteamup src/server.js';

// The name of the calling worker thread in ps -L, top -H and the freeze records (stall.js), instead of
// the app's own name on every one of them. At most 15 characters; Linux only.
export function nameThread(name) {
  try {
    fs.writeFileSync('/proc/thread-self/comm', name);
  } catch {
    // not Linux
  }
}

export function nameProcess(proc = process) {
  proc.title = PROCESS_TITLE;
  return proc.title;
}
