// A freeze in which the app barely used the CPU (waiting, not working) could not say what
// the thread waited on: CPU, page faults and host pressure only rule things out. Two freezes on
// 27 Nov (8.8 s and 2.4 s, 13-19% CPU) stayed unexplained. A watchdog thread now reads the main
// thread's own kernel state while it is held up (run state, the system call it sits in, the kernel
// wait channel, and the file for a file call), so the next freeze names its wait.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createStallWatch, createWaitSampler, describeWait } from '../src/stall.js';

const linux = process.platform === 'linux' && fs.existsSync(`/proc/self/task/${process.pid}/syscall`);
const blockFor = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const settle = (ms) => new Promise((r) => setTimeout(r, ms));

test('the watchdog names a futex wait the main thread is blocked in', { skip: !linux }, async (t) => {
  const s = createWaitSampler({ afterMs: 300, everyMs: 50 });
  t.after(() => s.close());
  await s.ready;
  s.beat();
  blockFor(1200);
  const samples = s.drain();
  assert.ok(samples.length >= 5, `samples taken while blocked: ${samples.length}`);
  const top = describeWait(samples);
  assert.equal(top.state, 'S', JSON.stringify(top));
  assert.equal(top.syscall, 'futex', JSON.stringify(top));
  // Nothing is sampled while the loop runs on time. On a busy machine it may not, and a sample is then right,
  // so only a stretch that really was on time is judged.
  let onTime = false;
  for (let go = 0; go < 40 && !onTime; go++) {
    s.beat();
    await settle(50); // a sample already being taken lands before the count starts
    s.drain();
    let last = performance.now();
    let longest = 0;
    s.beat();
    for (let i = 0; i < 6; i++) {
      await settle(50);
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
      s.beat();
    }
    const taken = s.drain().length;
    onTime = longest < 200;
    if (onTime) assert.equal(taken, 0);
  }
  assert.ok(onTime, 'the loop was never on time, so nothing was judged');
});

test('the watchdog names a blocking child process and a file the thread is held on', { skip: !linux }, async (t) => {
  const s = createWaitSampler({ afterMs: 300, everyMs: 50 });
  t.after(() => s.close());
  await s.ready;
  s.beat();
  execFileSync('sleep', ['1.2']);
  const child = describeWait(s.drain());
  assert.match(child.syscall, /^(wait4|poll|ppoll|epoll_wait|epoll_pwait|read|waitid)$/, JSON.stringify(child));
  assert.equal(child.state, 'S');

  // A read held on a FIFO no one writes to yet: the file is named.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stall-wait-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fifo = path.join(dir, 'held.fifo');
  execFileSync('mkfifo', [fifo]);
  const fd = fs.openSync(fifo, fs.constants.O_RDWR);
  // The writer is another process, so the read below blocks the main thread for ~1 s.
  const writer = spawn('sh', ['-c', `sleep 1; printf x > ${fifo}`]);
  s.beat();
  fs.readSync(fd, Buffer.alloc(1));
  fs.closeSync(fd);
  await new Promise((r) => writer.on('exit', r));
  const held = describeWait(s.drain());
  assert.equal(held.syscall, 'read', JSON.stringify(held));
  assert.equal(held.file, fifo);
});

test('a waiting freeze says what it waited on, with the kernel evidence', () => {
  const recorded = [];
  let cpu = 1000;
  const samples = [
    ...Array(30).fill({ state: 'D', syscall: 'fsync', wchan: 'jbd2_log_wait_commit', file: '/home/alex/projects/techteamup/data/techteamup.db' }),
    ...Array(4).fill({ state: 'R', syscall: 'running', wchan: '0', file: null }),
  ];
  const stalls = createStallWatch({
    record: (e) => recorded.push(e),
    resources: () => ({ cpu, majflt: 3, invol: 10, vol: 40 }),
    pressure: () => ({}),
    sampler: { beat() {}, drain: () => samples, close() {} },
  });
  cpu = 1100;
  stalls.freeze(3400, 10_000, { u: { cpu: 1000, majflt: 3, invol: 9, vol: 10 }, p: {} });
  assert.equal(recorded[0].message, 'Server froze for 3.4 s waiting, not working (100 ms of CPU), on fsync of techteamup.db, no page request open');
  assert.equal(recorded[0].detail.voluntary_switches, 30);
  assert.deepEqual(recorded[0].detail.thread, [
    { state: 'D', syscall: 'fsync', wchan: 'jbd2_log_wait_commit', file: '/home/alex/projects/techteamup/data/techteamup.db', samples: 30 },
    { state: 'R', syscall: 'running', wchan: '0', file: null, samples: 4 },
  ]);

  // A busy freeze keeps its wording: what the thread did is in the detail only.
  cpu = 4000;
  stalls.freeze(2000, 20_000, { u: { cpu: 2200, majflt: 3, invol: 9, vol: 10 }, p: {} });
  assert.equal(recorded[1].message, 'Server froze for 2.0 s (background work, no page request open)');
  assert.ok(recorded[1].detail.thread);
});

test('the running stall watch records what a real blocked freeze waited on', { skip: !linux }, async (t) => {
  const recorded = [];
  const sampler = createWaitSampler();
  await sampler.ready;
  const stalls = createStallWatch({ record: (e) => recorded.push(e), pressure: () => ({}), sampler });
  t.after(() => stalls.stop());
  stalls.start();
  await settle(300);
  blockFor(1500);
  await settle(400);
  assert.equal(recorded.length, 1, JSON.stringify(recorded));
  assert.match(recorded[0].message, /^Server froze for 1\.\d s waiting, not working \(\d+ ms of CPU\), on futex, no page request open$/);
  assert.equal(recorded[0].detail.thread[0].syscall, 'futex');
  assert.equal(recorded[0].detail.thread[0].state, 'S');
  assert.ok(recorded[0].detail.voluntary_switches >= 0);
});
