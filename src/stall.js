// The server's own freezes, recorded as errors. The app runs on one thread: anything slow
// and synchronous (a query scanning a table, a big report) stalls every page, live stream and
// heartbeat at once. Owners saw it as "disconnecting", yet nothing reached the error log, because
// no request failed: they were only late. A timer that runs late by more than a second is a freeze;
// it is recorded with the page request that was being answered during it, or as background work,
// so the reviewer knows where to look (one group per page or per background).
// A late timer is not always the app's own work: the host can hold the whole process up
// (memory being reclaimed, the disk saturated, other jobs on the box), and then no page or
// background job of ours is to blame. Each freeze therefore carries what the process itself did
// during it (CPU time, page faults read from disk) and how long the host's processes were stalled
// on memory, IO and CPU. A freeze in which the app used little CPU was a wait, not work: on the
// disk (a flush or a cold read on a busy host), on another process or a lock. It says so, because a
// profile of the code it names would show nothing; the stall figures say which wait it was.
// A freeze in which the app used little CPU could only be ruled in or out by those figures, never
// named (freezes of several seconds at 13-19% CPU could stay unexplained). A
// watchdog thread (createWaitSampler) now reads the main thread's own kernel state while it is
// held up: whether it was runnable (waiting for the CPU) or asleep, the system call it sat in, the
// kernel's wait channel and, for a call on a file, which file. The freeze then says what it waited on.
import fs from 'node:fs';
import path from 'node:path';
import { MessageChannel, Worker, receiveMessageOnPort } from 'node:worker_threads';

const THRESHOLD_MS = 1000;
const EVERY_MS = 250;
const KEEP = 200;
const IDLE = Symbol('stall request');

// /t/SYS-12/partial -> /t/:ref/partial, so one page is one group whatever the task.
export const pageOf = (method, url) => `${method} ${String(url || '/').replace(/\?.*$/, '').replace(/\/t\/[^/]+/, '/t/:ref').replace(/\/run\/[^/]+/, '/run/:sid').replace(/\/(runs|routines|errors)\/[^/]+/, '/$1/:id').replace(/\/\d+(?=\/|$)/g, '/:n')}`;

// The requests that did at least this share of a freeze between them are what it was spent on.
const WORK_SHARE = 0.5;

// How long a list of [start, end] stretches covers inside [from, to], overlaps counted once.
export function covered(spans, from, to) {
  let sum = 0;
  let upTo = from;
  for (const [a, b] of [...spans].sort((x, y) => x[0] - y[0])) {
    const start = Math.max(a, upTo);
    const end = Math.min(b, to);
    if (end > start) {
      sum += end - start;
      upTo = end;
    }
  }
  return sum;
}

// Below this share of the freeze spent on the CPU, the thread was waiting rather than working.
const WAIT_SHARE = 0.3;

// The host's pressure stall totals (microseconds some process waited on memory / IO), Linux only.
export function readPressure(read = (f) => fs.readFileSync(f, 'utf8')) {
  const out = {};
  for (const k of ['memory', 'io', 'cpu']) {
    try {
      const m = read(`/proc/pressure/${k}`).match(/^some .*total=(\d+)/m);
      if (m) out[k] = Number(m[1]);
    } catch {
      // no PSI on this host
    }
  }
  return out;
}

const usage = () => {
  const r = process.resourceUsage();
  return { cpu: (r.userCPUTime + r.systemCPUTime) / 1000, majflt: r.majorPageFault, invol: r.involuntaryContextSwitches, vol: r.voluntaryContextSwitches };
};

// The watchdog thread. It reads only /proc/self/task/<main thread>: same process, so no ptrace
// permission is needed. x86-64 system call numbers; others show as 'syscall N'.
const SAMPLER = `
const { workerData } = require('node:worker_threads');
const fs = require('node:fs');
const { beat, stmt, port, tid, afterMs, everyMs, x64 } = workerData;
const inStmt = stmt ? new Int32Array(stmt) : null;
const base = '/proc/self/task/' + tid;
const NAMES = { 0: 'read', 1: 'write', 2: 'open', 3: 'close', 4: 'stat', 5: 'fstat', 7: 'poll', 8: 'lseek', 9: 'mmap', 11: 'munmap', 16: 'ioctl', 17: 'pread64', 18: 'pwrite64', 19: 'readv', 20: 'writev', 23: 'select', 35: 'nanosleep', 56: 'clone', 57: 'fork', 59: 'execve', 61: 'wait4', 72: 'fcntl', 73: 'flock', 74: 'fsync', 75: 'fdatasync', 77: 'ftruncate', 82: 'rename', 87: 'unlink', 202: 'futex', 217: 'getdents64', 230: 'clock_nanosleep', 232: 'epoll_wait', 247: 'waitid', 257: 'openat', 262: 'newfstatat', 270: 'pselect6', 271: 'ppoll', 277: 'sync_file_range', 281: 'epoll_pwait', 285: 'fallocate', 295: 'preadv', 296: 'pwritev', 332: 'statx', 435: 'clone3', 441: 'epoll_pwait2' };
const ON_FD = new Set([0, 1, 5, 8, 16, 17, 18, 19, 20, 72, 73, 74, 75, 77, 217, 277, 285, 295, 296]);
function sample() {
  const out = { state: '?', syscall: '?', wchan: '?', file: null, stmt: inStmt ? Atomics.load(inStmt, 0) : 0 };
  try { const st = fs.readFileSync(base + '/stat', 'utf8'); out.state = st.slice(st.lastIndexOf(')') + 2).split(' ')[0]; } catch {}
  try { out.wchan = fs.readFileSync(base + '/wchan', 'utf8').trim() || '0'; } catch {}
  try {
    const sc = fs.readFileSync(base + '/syscall', 'utf8').trim().split(' ');
    if (sc[0] === 'running') out.syscall = 'running';
    else {
      const nr = Number(sc[0]);
      out.syscall = nr === -1 ? 'none' : (x64 && NAMES[nr]) || 'syscall ' + nr;
      if (x64 && ON_FD.has(nr)) { try { out.file = fs.readlinkSync('/proc/self/fd/' + parseInt(sc[1], 16)); } catch {} }
    }
  } catch {}
  return out;
}
const last = new BigInt64Array(beat);
setInterval(() => {
  const at = Number(Atomics.load(last, 0));
  if (at && Date.now() - at >= afterMs) port.postMessage(sample());
}, everyMs);
`;

// Samples the main thread's kernel state while its event loop is late by afterMs or more. The
// loop calls beat() on time; drain() returns (and clears) what was sampled since. Linux only:
// elsewhere, or if the thread cannot start, there is no sampler and freezes carry no thread detail.
// The database statement running on the app's thread: a freeze waiting on the database file
// said only "pread64 of techteamup.db", not which of hundreds of statements, so a pass the profiles
// missed could not be named. Each call on a statement (and exec/pragma) marks its number in shared
// memory for the time it runs; the sampler reads the mark with the thread's state and the record names
// the SQL. A mark is one integer write either side of a call; numbers are given per distinct SQL text.
const STMT_MAX = 5000;
export function trackStatements(Database, cur) {
  const ids = new Map();
  const sqls = [null];
  const idOf = (sql) => {
    let id = ids.get(sql);
    if (id == null) {
      if (sqls.length >= STMT_MAX) return 0;
      id = sqls.length;
      sqls.push(String(sql));
      ids.set(sql, id);
    }
    return id;
  };
  const wrap = (fn, sqlOf) => function (...a) {
    const prev = Atomics.exchange(cur, 0, idOf(sqlOf(this, a)));
    try {
      return fn.apply(this, a);
    } finally {
      Atomics.store(cur, 0, prev);
    }
  };
  const probe = new Database(':memory:');
  const S = Object.getPrototypeOf(probe.prepare('SELECT 1'));
  probe.close();
  if (S.__ttuTracked) return (id) => sqls[id] ?? null;
  for (const m of ['run', 'get', 'all']) S[m] = wrap(S[m], (st) => st.source);
  const iterate = S.iterate;
  // An iterator runs a step of its statement at each next(), with other code in between.
  S.iterate = function (...a) {
    const it = iterate.apply(this, a);
    const id = idOf(this.source);
    return {
      next(v) {
        const prev = Atomics.exchange(cur, 0, id);
        try {
          return it.next(v);
        } finally {
          Atomics.store(cur, 0, prev);
        }
      },
      return(v) {
        return it.return ? it.return(v) : { done: true, value: v };
      },
      [Symbol.iterator]() {
        return this;
      },
    };
  };
  for (const m of ['exec', 'pragma']) Database.prototype[m] = wrap(Database.prototype[m], (_db, a) => `${m}: ${a[0]}`);
  Object.defineProperty(S, '__ttuTracked', { value: true });
  return (id) => sqls[id] ?? null;
}

export function createWaitSampler({ afterMs = 600, everyMs = 100, Database = null } = {}) {
  if (process.platform !== 'linux' || !fs.existsSync(`/proc/self/task/${process.pid}/syscall`)) return null;
  try {
    const beatBuf = new SharedArrayBuffer(8);
    const last = new BigInt64Array(beatBuf);
    const stmtBuf = Database ? new SharedArrayBuffer(4) : null;
    const sqlOf = Database ? trackStatements(Database, new Int32Array(stmtBuf)) : () => null;
    const { port1, port2 } = new MessageChannel();
    const worker = new Worker(SAMPLER, { eval: true, workerData: { beat: beatBuf, stmt: stmtBuf, port: port2, tid: process.pid, afterMs, everyMs, x64: process.arch === 'x64' }, transferList: [port2], resourceLimits: { maxOldGenerationSizeMb: 16 } });
    worker.on('error', () => {});
    // Held until it runs, then never keeps the app (or a test) alive on its own.
    const ready = new Promise((r) => worker.once('online', () => {
      worker.unref();
      r();
    }));
    const beat = () => Atomics.store(last, 0, BigInt(Date.now()));
    const drain = () => {
      const out = [];
      for (let m = receiveMessageOnPort(port1); m; m = receiveMessageOnPort(port1)) {
        const { stmt, ...s } = m.message;
        out.push(stmt ? { ...s, sql: sqlOf(stmt) } : s);
      }
      return out;
    };
    const close = () => {
      port1.close();
      return worker.terminate();
    };
    return { ready, beat, drain, close };
  } catch {
    return null;
  }
}

// Samples grouped by what the thread was doing, most frequent first.
export function groupWaits(samples) {
  const by = new Map();
  for (const x of samples || []) {
    const k = `${x.state}|${x.syscall}|${x.wchan}|${x.file}`;
    const g = by.get(k) || { state: x.state, syscall: x.syscall, wchan: x.wchan, file: x.file ?? null, samples: 0 };
    g.samples++;
    by.set(k, g);
  }
  return [...by.values()].sort((a, b) => b.samples - a.samples);
}
export const describeWait = (samples) => groupWaits(samples)[0] || null;

// The statements the thread was in during a freeze, most samples first (SQL cut to 300 characters).
export function groupStatements(samples) {
  const by = new Map();
  for (const x of samples || []) if (x.sql) by.set(x.sql, (by.get(x.sql) || 0) + 1);
  return [...by].sort((a, b) => b[1] - a[1]).map(([sql, n]) => ({ sql: sql.replace(/\s+/g, ' ').trim().slice(0, 300), samples: n }));
}

// The words for what a waiting thread waited on: runnable means it wanted the CPU and did not get it.
function waitWords(top) {
  if (!top) return '';
  if (top.state === 'R') return ', runnable but not given the CPU';
  if (!top.syscall || ['?', 'none', 'running'].includes(top.syscall)) return '';
  return `, on ${top.syscall}${top.file ? ` of ${path.basename(top.file)}` : ''}`;
}

export function createStallWatch({ record, thresholdMs = THRESHOLD_MS, everyMs = EVERY_MS, now = () => Date.now(), resources = usage, pressure = readPressure, sampler = null }) {
  const open = new Map();
  const done = [];
  let seq = 0;
  let timer = null;

  // Every request: when it started and ended, to name the one a freeze happened during.
  function middleware(req, res, next) {
    const id = ++seq;
    const r = { page: pageOf(req.method, req.originalUrl || req.url), start: now(), end: null, idle: [], work: [] };
    open.set(id, r);
    req[IDLE] = r;
    const end = () => {
      if (!open.delete(id)) return;
      r.end = now();
      done.push(r);
      if (done.length > KEEP) done.shift();
    };
    res.on('finish', end);
    res.on('close', end);
    working(req, next);
  }

  // Runs one stretch of a request's own work and notes when it ran. A page is drawn in one such
  // stretch, but its answer is only finished once the thread is free again, so the time a request was
  // open says little about what it did: of ten lists drawn back to back, all ten end together.
  function working(req, fn) {
    const r = req[IDLE];
    if (!r) return fn();
    const from = now();
    try {
      return fn();
    } finally {
      const to = now();
      if (to > from) r.work.push([from, to]);
    }
  }

  // A request that waits on purpose (a routine run's long-poll for a run slot, up to 25 s) is open
  // nearly all the time but does nothing while it waits: a freeze then is never its doing.
  // The wait is marked so the freeze names what really ran, as with the live streams below.
  async function idleWhile(req, promise) {
    const ready = waits(req);
    try {
      return await promise;
    } finally {
      ready();
    }
  }
  // Marks the request as waiting from now until the function it returns is called (a page waiting its
  // turn to be drawn, turns.js).
  function waits(req) {
    const r = req[IDLE];
    if (!r) return () => {};
    const span = [now(), null];
    r.idle.push(span);
    return () => {
      span[1] = now();
    };
  }

  // A freeze of lagMs that ended at `at`: the requests open during it, longest first. `before` is
  // the process's own use and the host's pressure at the last on-time tick, to tell an app that
  // was busy from one the host held up.
  function freeze(lagMs, at = now(), before = null, samples = sampler ? sampler.drain() : []) {
    const from = at - lagMs;
    const waiting = (r) => r.idle.some(([a, b]) => a <= from + everyMs && (b == null || b >= at - everyMs));
    // Live streams are open all the time: they are never the cause.
    const asked = [...open.values(), ...done].filter((r) => !/ \/(events|t\/:ref\/live)$/.test(r.page));
    const whole = asked.filter((r) => r.start <= from + everyMs && (r.end == null || r.end >= at - everyMs) && !waiting(r));
    // What the requests did in it, page by page, most first: how many, how long the thread worked for
    // them (worked_ms) and how long they were open and not waiting (open_ms). Many short pages one
    // after another fill a freeze that none of them was open for from end to end.
    const begun = from - everyMs; // the last on-time tick: the freeze began somewhere after it
    const byPage = new Map();
    for (const r of asked) {
      const work = covered(r.work, begun, at);
      const openMs = covered([[r.start, r.end ?? at]], begun, at) - covered(r.idle.map(([a, b]) => [a, b ?? at]), begun, at);
      if (openMs <= 0 && work <= 0) continue;
      const g = byPage.get(r.page) || { page: r.page, requests: 0, worked_ms: 0, open_ms: 0 };
      g.requests++;
      g.worked_ms += work;
      g.open_ms = Math.max(g.open_ms, openMs);
      byPage.set(r.page, g);
    }
    const filled = [...byPage.values()].map((g) => ({ ...g, worked_ms: Math.round(g.worked_ms), open_ms: Math.round(g.open_ms) })).sort((a, b) => b.worked_ms - a.worked_ms || b.open_ms - a.open_ms);
    const worked = covered(asked.flatMap((r) => r.work), begun, at);
    const main = worked >= lagMs * WORK_SHARE;
    // First the pages the time went on; then any open the whole way through (their work may have been
    // done in parts that are not timed).
    const pages = [...new Set([...(main ? filled.filter((g) => g.worked_ms > 0).map((g) => g.page) : []), ...whole.map((r) => r.page)])];
    const secs = (lagMs / 1000).toFixed(1);
    const detail = { frozen_ms: Math.round(lagMs), pages };
    if (filled.length) detail.requests = filled.slice(0, 5);
    let idleThread = false;
    if (before) {
      const u = resources();
      const p = pressure();
      detail.cpu_ms = Math.round(u.cpu - before.u.cpu);
      detail.major_faults = u.majflt - before.u.majflt;
      detail.involuntary_switches = u.invol - before.u.invol;
      if (u.vol != null && before.u.vol != null) detail.voluntary_switches = u.vol - before.u.vol;
      for (const k of Object.keys(p)) if (before.p[k] != null) detail[`host_${k}_stall_ms`] = Math.round((p[k] - before.p[k]) / 1000);
      idleThread = detail.cpu_ms < lagMs * WAIT_SHARE;
      detail.waiting = idleThread;
    }
    const thread = groupWaits(samples);
    if (thread.length) detail.thread = thread.slice(0, 3);
    const statements = groupStatements(samples);
    if (statements.length) detail.statements = statements.slice(0, 3);
    // A request that took part without filling it is named too, with its share, never left out.
    const part = !pages.length && filled[0] ? `${filled[0].page} ${filled[0].worked_ms ? `took ${(filled[0].worked_ms / 1000).toFixed(1)} s of it` : `was open for ${(filled[0].open_ms / 1000).toFixed(1)} s of it`}` : '';
    const message = idleThread
      ? `Server froze for ${secs} s waiting, not working (${detail.cpu_ms} ms of CPU)${waitWords(thread[0])}${pages.length ? ` while answering ${pages[0]}` : part ? `; ${part}` : ', no page request open'}`
      : pages.length
        ? `Server froze for ${secs} s while answering ${pages[0]}`
        : `Server froze for ${secs} s (background work, ${part || 'no page request open'})`;
    record({ source: 'server', kind: 'stall', message, where: pages[0] || 'background', detail });
    return message;
  }

  function start() {
    if (timer) return;
    let expected = now() + everyMs;
    let last = { u: resources(), p: pressure() };
    sampler?.beat();
    timer = setInterval(() => {
      const t = now();
      const lag = t - expected;
      expected = t + everyMs;
      // What the watchdog saw since the last tick; kept only when that was a freeze.
      const samples = sampler ? sampler.drain() : [];
      if (lag >= thresholdMs) freeze(lag, t, last, samples);
      last = { u: resources(), p: pressure() };
      sampler?.beat();
    }, everyMs);
    timer.unref?.();
  }
  const stop = () => {
    clearInterval(timer);
    timer = null;
    sampler?.close();
  };
  return { middleware, start, stop, freeze, idleWhile, waits, working };
}
