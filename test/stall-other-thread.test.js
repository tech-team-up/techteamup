// A freeze asleep on a futex is the main thread waiting for another thread of this same process, and the
// record read only the main thread: a 2.0 s freeze said "on futex" and nothing could say which thread or
// why. (The main thread waits like that for a garbage collection's helper threads, and they can be held by
// a memory page that a low-priority program on the host is halfway through moving.) The record now names
// the thread that was held up, what held it, any collection that ran, and the app's own share of the
// host's pressure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';
import { execFileSync, spawn } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { createGcWatch, createStallWatch, createWaitSampler, groupOthers, readOwnPressure } from '../src/stall.js';
import { hugePageLine } from '../src/memprotect.js';

const linux = process.platform === 'linux' && fs.existsSync(`/proc/self/task/${process.pid}/syscall`);
const blockFor = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

test('a thread that is held up while the main one sleeps on a futex is named, with the file it is held on', { skip: !linux }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stall-other-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fifo = path.join(dir, 'held.fifo');
  execFileSync('mkfifo', [fifo]);
  const worker = new Worker(
    `const fs = require('node:fs');
     fs.writeFileSync('/proc/thread-self/comm', 'held-worker');
     const fd = fs.openSync(${JSON.stringify(fifo)}, fs.constants.O_RDWR);
     require('node:worker_threads').parentPort.postMessage('reading');
     fs.readSync(fd, Buffer.alloc(1));`,
    { eval: true },
  );
  await new Promise((r) => worker.once('message', r));
  const s = createWaitSampler({ afterMs: 300, everyMs: 50 });
  t.after(() => s.close());
  await s.ready;
  s.beat();
  blockFor(1200);
  const samples = s.drain();
  // Let the worker go before anything can fail.
  const gone = new Promise((r) => worker.once('exit', r));
  spawn('sh', ['-c', `printf x > ${fifo}`]);
  await gone;
  const top = groupOthers(samples).find((x) => x.name === 'held-worker');
  assert.ok(top, JSON.stringify(groupOthers(samples)));
  assert.equal(top.syscall, 'read');
  assert.equal(top.file, fifo);
  assert.ok(top.samples >= 5, `sampled ${top.samples} times`);
  assert.ok(top.cpu_ms < 100);
  // The watchdog itself is not reported.
  assert.ok(groupOthers(samples).every((x) => x.name !== 'ttu-stallwatch'));
});

const held = (others) => ({ state: 'S', syscall: 'futex', wchan: 'futex_wait_queue', file: null, others });
function freezeOf({ samples, gc = [], before = {}, after = {} }) {
  const recorded = [];
  const stalls = createStallWatch({
    record: (e) => recorded.push(e),
    resources: () => ({ cpu: 76, majflt: 0, invol: 6, vol: 28 }),
    pressure: () => ({ memory: 1_961_000 }),
    ownPressure: () => after,
    sampler: { beat() {}, drain: () => samples, close() {} },
    gc: { between: (from, to) => gc.filter((g) => g.end > from && g.start < to), close() {} },
  });
  stalls.freeze(2028, 100_000, { u: { cpu: 0, majflt: 0, invol: 0, vol: 0 }, p: { memory: 0 }, o: before });
  return recorded[0];
}

test('a collection held up by a page another program was moving says so', () => {
  const helper = { tid: 11, name: 'node', state: 'D', syscall: 'none', wchan: 'migration_entry_wait_on_locked', file: null, ran: 500 };
  const e = freezeOf({
    samples: Array(16).fill(held([helper])),
    gc: [{ kind: 'minor', start: 97_900, end: 99_990 }, { kind: 'minor', start: 1000, end: 1010 }],
    before: { memory: 1_270_000 },
    after: { memory: 1_270_000 },
  });
  assert.equal(e.message, 'Server froze for 2.0 s waiting, not working (76 ms of CPU), on futex (garbage collection), held up by its own thread node waiting for a memory page another program was moving, no page request open');
  assert.deepEqual(e.detail.other_threads, [{ name: 'node', state: 'D', syscall: 'none', wchan: 'migration_entry_wait_on_locked', file: null, samples: 16, cpu_ms: 0 }]);
  assert.deepEqual(e.detail.garbage_collection, { ms: 2090, runs: 1, longest_ms: 2090, kinds: ['minor'] });
  // The host was short of memory; the app was not.
  assert.equal(e.detail.host_memory_stall_ms, 1961);
  assert.equal(e.detail.app_memory_stall_ms, 0);
});

test('a helper that never got a processor, a worker on a file, and a futex nothing explains', () => {
  const runnable = { tid: 11, name: 'node', state: 'R', syscall: 'running', wchan: '0', file: null, ran: 500 };
  assert.match(freezeOf({ samples: Array(16).fill(held([runnable])) }).message, /, on futex, held up by its own thread node waiting for a processor, no page request open$/);
  // Runnable and getting the processor is working, not waiting.
  const busy = Array.from({ length: 16 }, (_, i) => held([{ ...runnable, ran: 500 + i * 100 }]));
  assert.match(freezeOf({ samples: busy }).message, /, on futex, held up by its own thread node, which was working, no page request open$/);
  const sync = { tid: 12, name: 'ttu-walsync', state: 'D', syscall: 'fdatasync', wchan: 'jbd2_log_wait_commit', file: '/data/durable/techteamup.db-wal', ran: 9 };
  // A worker busy with the disk is in the detail; that it held the main thread is not known, so not said.
  const disk = freezeOf({ samples: Array(16).fill(held([sync])) });
  assert.match(disk.message, /, on futex, while its own thread ttu-walsync waited for fdatasync of techteamup\.db-wal, no page/);
  // Seen in a few samples only: in the detail, never in the message.
  const some = freezeOf({ samples: [...Array(3).fill(held([sync])), ...Array(13).fill(held([]))] });
  assert.match(some.message, /, on futex, no page request open$/);
  assert.equal(some.detail.other_threads[0].samples, 3);
});

test('the main thread itself waiting for a page being moved, or for its memory map, is named', () => {
  const page = { state: 'D', syscall: 'none', wchan: 'migration_entry_wait_on_locked', file: null };
  assert.match(freezeOf({ samples: Array(6).fill(page) }).message, /\(76 ms of CPU\), on a memory page another program was moving, no page/);
  const map = { state: 'D', syscall: 'syscall 10', wchan: 'rwsem_down_write_slowpath', file: null };
  assert.match(freezeOf({ samples: Array(6).fill(map) }).message, /, on the lock on its memory map, no page/);
});

test('collections of the main thread are seen', async (t) => {
  v8.setFlagsFromString('--expose-gc');
  const collect = vm.runInNewContext('gc');
  const gc = createGcWatch();
  t.after(() => gc.close());
  const from = Date.now();
  collect();
  const to = Date.now() + 1;
  for (let i = 0; i < 100 && !gc.between(from, to).length; i++) await new Promise((r) => setTimeout(r, 10));
  const all = gc.between(from, to);
  const g = all.find((x) => x.kind === 'major');
  assert.ok(g, JSON.stringify(all));
  assert.ok(g.end > g.start && g.start >= from - 5 && g.end <= to + 5);
  assert.equal(gc.between(from - 5000, from - 4000).length, 0);
});

test('the app’s own pressure is its control group’s, and nothing where there is none', { skip: !linux }, () => {
  assert.deepEqual(readOwnPressure(null), {});
  assert.deepEqual(readOwnPressure('/no/such/group'), {});
});

test('the start-up log says when the kernel lets any program move the app’s memory while it waits', () => {
  const line = (chosen) => hugePageLine(() => `${['always', 'defer', 'defer+madvise', 'madvise', 'never'].map((m) => (m === chosen ? `[${m}]` : m)).join(' ')}\n`);
  assert.match(line('madvise'), /"madvise".*as root, set it to "defer".*Host settings/);
  assert.match(line('always'), /"always"/);
  assert.match(line('defer+madvise'), /"defer\+madvise"/);
  assert.equal(line('defer'), null);
  assert.equal(line('never'), null);
  const missing = () => {
    throw new Error('no such file');
  };
  assert.equal(hugePageLine(missing), null);
});

test('the installer tells the admin about it', () => {
  const sh = fs.readFileSync(new URL('../scripts/install.sh', import.meta.url), 'utf8');
  assert.match(sh, /transparent_hugepage\/defrag/);
  assert.match(sh, /note "[^"]*hugepages\.conf/);
});

test('a freeze filled by the app\'s own memory stall says so, whatever one sample of the thread caught', () => {
  // 1.2 s with 39 ms of CPU, caught once, runnable: it read \"runnable but not given the CPU\" with a CPU stall of 3 ms.
  const ready = { state: 'R', syscall: 'running', wchan: '0', file: null };
  const none = { memory: 0, cpu: 0 };
  assert.equal(freezeOf({ samples: [ready], before: none, after: { memory: 1_320_000, cpu: 3000 } }).message, 'Server froze for 2.0 s waiting, not working (76 ms of CPU), while the server was short of memory, no page request open');
  assert.match(freezeOf({ samples: [], before: none, after: { memory: 1_320_000, cpu: 3000 } }).message, /, while the server was short of memory, no page/);
  // Kept off the processor, or little of it memory: as before.
  assert.match(freezeOf({ samples: [ready], before: none, after: { memory: 1_320_000, cpu: 1_500_000 } }).message, /, runnable but not given the CPU, no page/);
  assert.match(freezeOf({ samples: [ready], before: none, after: { memory: 300_000, cpu: 3000 } }).message, /, runnable but not given the CPU, no page/);
  // A wait that was named says more.
  const page = { state: 'D', syscall: 'none', wchan: 'migration_entry_wait_on_locked', file: null };
  assert.match(freezeOf({ samples: Array(6).fill(page), before: none, after: { memory: 1_900_000, cpu: 0 } }).message, /, on a memory page another program was moving, no page/);
});
