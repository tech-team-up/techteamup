// The server freezing is recorded as an error, and an error that comes back after its fix
// task closed is new again. Freezes of several seconds once never reached the error log (nothing failed, it
// was only late), and "reviewed" was final, so errors whose fix didn't hold recurred unseen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { openDb } from '../src/db.js';
import { createErrorLog } from '../src/errors.js';
import { createStallWatch, pageOf, readPressure } from '../src/stall.js';
import { setup } from './helpers.js';

// Real work: holds the thread until this process has used ms of CPU itself. Counting wall time
// instead let a loaded host (the full suite) pre-empt it, so the work was mostly waiting: 1.3 s
// of wall time came to 887 ms of CPU, and the stall watch rightly called it waiting.
const busy = (ms) => {
  const start = process.cpuUsage();
  const used = () => {
    const u = process.cpuUsage(start);
    return (u.user + u.system) / 1000;
  };
  while (used() < ms);
};

test('a page that holds the server for over a second is recorded as a freeze of that page', async (t) => {
  const recorded = [];
  // The thread's CPU is read as the wall clock: the page's busy loop is all work. On a host busy
  // enough to stretch 1.3 s of work to 6.6 s, the real reading rightly said "waiting, not working",
  // which is the watch's other wording, not what this test is about (which page is blamed).
  const stalls = createStallWatch({ record: (e) => recorded.push(e), resources: () => ({ cpu: performance.now(), majflt: 0, invol: 0, vol: 0 }) });
  const app = express();
  app.use(stalls.middleware);
  app.get('/events', (req, res) => res.write('data: {}\n\n')); // a live stream left open
  app.get('/t/:ref/slow', (req, res) => {
    busy(1300);
    res.send('ok');
  });
  app.get('/fast', (req, res) => res.send('ok'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => {
    stalls.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const live = new AbortController();
  fetch(`${base}/events`, { signal: live.signal }).catch(() => {});
  t.after(() => live.abort());
  stalls.start();
  await new Promise((r) => setTimeout(r, 300));
  await (await fetch(`${base}/fast`)).text();
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(recorded, [], 'a quick page is no freeze');
  await (await fetch(`${base}/t/SYS-9/slow?x=1`)).text();
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(recorded.length, 1, JSON.stringify(recorded));
  assert.equal(recorded[0].kind, 'stall');
  // Real work takes longer on a loaded host (2.2 s under the full suite): the wording, the page and
  // over a second are what count.
  assert.match(recorded[0].message, /^Server froze for \d+\.\d s while answering GET \/t\/:ref\/slow$/);
  assert.ok(recorded[0].detail.frozen_ms >= 1000);
  assert.deepEqual(recorded[0].detail.pages, ['GET /t/:ref/slow'], 'the open live stream is never blamed');
});

test('a freeze with no page request open is background work', () => {
  const recorded = [];
  const stalls = createStallWatch({ record: (e) => recorded.push(e) });
  stalls.freeze(6200);
  assert.equal(recorded[0].message, 'Server froze for 6.2 s (background work, no page request open)');
  assert.equal(recorded[0].where, 'background');
});

test('freezes group by page, not by how long they lasted', () => {
  const db = openDb(':memory:');
  const errors = createErrorLog({ db, build: 'b1', isOlderBuild: () => false });
  const stalls = createStallWatch({ record: (e) => errors.record(e) });
  stalls.freeze(5400);
  stalls.freeze(12900);
  stalls.freeze(1100);
  const groups = errors.groups();
  assert.equal(groups.length, 1);
  assert.equal(groups[0].count, 3);
  assert.equal(pageOf('GET', '/runs/abc123/x?y=1'), 'GET /runs/:id/x');
  db.close();
});

test('a reviewed error back after its fix task is done is new again; while the task is open it only counts', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  const errors = createErrorLog({ db, build: 'b1', isOlderBuild: () => false });
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Fix the refusal', brief: 'b', start: false });
  const id = errors.record({ source: 'server', kind: 'mcp', message: 'task_update: refused' });
  errors.mark([id], { status: 'reviewed', task_ref: 'SYS-1', note: 'fix task filed' });
  errors.record({ source: 'server', kind: 'mcp', message: 'task_update: refused' });
  assert.equal(errors.group(id).status, 'reviewed', 'its fix task is still open');
  db.prepare("UPDATE tasks SET status = 'done' WHERE ref = 'SYS-1'").run();
  errors.record({ source: 'server', kind: 'mcp', message: 'task_update: refused' });
  assert.equal(errors.group(id).status, 'new', 'back after its task was done');
  assert.equal(errors.group(id).task_ref, 'SYS-1', 'the reviewer sees which fix did not hold');

  const other = errors.record({ source: 'server', kind: 'mcp', message: 'worker_attach: refused' });
  errors.mark([other], { status: 'reviewed', note: 'rule working, assistant recovered' });
  errors.record({ source: 'server', kind: 'mcp', message: 'worker_attach: refused' });
  assert.equal(errors.group(other).status, 'new', 'reviewed with no task: a repeat is looked at again');

  const quiet = errors.record({ source: 'server', kind: 'log', message: 'expected noise' });
  errors.mark([quiet], { status: 'ignored', note: 'noise' });
  errors.record({ source: 'server', kind: 'log', message: 'expected noise' });
  assert.equal(errors.group(quiet).status, 'ignored', 'ignored stays ignored');
});

// A freeze in which the app used next to no CPU was a wait (a disk flush or cold read on a
// busy host, another process, a lock), not work: profiling the request it named showed nothing.
test('a freeze in which the app barely used the CPU says it was waiting, with the evidence', () => {
  const recorded = [];
  let cpu = 1000;
  let mem = 5_000_000;
  const stalls = createStallWatch({
    record: (e) => recorded.push(e),
    resources: () => ({ cpu, majflt: 3, invol: 10 }),
    pressure: () => ({ memory: mem, io: 2_000_000 }),
  });
  const before = { u: { cpu: 1000, majflt: 1, invol: 9 }, p: { memory: 3_000_000, io: 2_000_000 } };
  cpu = 1040; // 40 ms of CPU in a 2.5 s freeze
  stalls.freeze(2500, 10_000, before);
  assert.equal(recorded[0].message, 'Server froze for 2.5 s waiting, not working (40 ms of CPU), no page request open');
  assert.equal(recorded[0].where, 'background');
  assert.deepEqual(recorded[0].detail, { frozen_ms: 2500, pages: [], cpu_ms: 40, major_faults: 2, involuntary_switches: 1, host_memory_stall_ms: 2000, host_io_stall_ms: 0, waiting: true });

  // The app busy on the CPU for most of the freeze is the app's own: named as before.
  cpu = 3000;
  mem = 3_000_000;
  stalls.freeze(1800, 20_000, { u: { cpu: 1500, majflt: 3, invol: 10 }, p: { memory: 3_000_000 } });
  assert.equal(recorded[1].message, 'Server froze for 1.8 s (background work, no page request open)');
  assert.equal(recorded[1].detail.cpu_ms, 1500);
  assert.equal(recorded[1].detail.waiting, false);
});

test('a real busy freeze measured by the running watch is the app, not the host', async (t) => {
  const recorded = [];
  const stalls = createStallWatch({ record: (e) => recorded.push(e), pressure: () => ({}) });
  t.after(() => stalls.stop());
  stalls.start();
  await new Promise((r) => setTimeout(r, 300));
  busy(1300);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(recorded.length, 1, JSON.stringify(recorded));
  assert.equal(recorded[0].where, 'background');
  assert.ok(recorded[0].detail.cpu_ms >= 1000, JSON.stringify(recorded[0].detail));
});

test('host pressure totals are read from /proc/pressure and missing files are skipped', () => {
  const files = { '/proc/pressure/memory': 'some avg10=0.00 avg60=0.00 avg300=0.00 total=19740859\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=18305166\n' };
  assert.deepEqual(readPressure((f) => {
    if (!(f in files)) throw new Error('ENOENT');
    return files[f];
  }), { memory: 19740859 });
});

// A live profile left attached held a release restart for 90 s ('Waiting for the debugger
// to disconnect...'), until systemd killed the app. The shutdown closes the inspector first.
test('the shutdown closes an open inspector so an attached debugger cannot hold a restart', async () => {
  const { closeInspector } = await import('../src/server.js');
  const calls = [];
  assert.equal(closeInspector({ url: () => undefined, close: () => calls.push('close') }), false, 'nothing open: nothing to close');
  assert.equal(closeInspector({ url: () => 'ws://127.0.0.1:9229/x', close: () => calls.push('close') }), true);
  assert.deepEqual(calls, ['close']);
  assert.equal(closeInspector({ url: () => 'ws://x', close: () => { throw new Error('gone'); } }), false, 'a failing close never stops the shutdown');
});

test('a real inspector opened in this process is closed', async () => {
  const { closeInspector } = await import('../src/server.js');
  const inspector = (await import('node:inspector')).default;
  inspector.open(0, '127.0.0.1');
  assert.ok(inspector.url());
  assert.equal(closeInspector(), true);
  assert.equal(inspector.url(), undefined);
});

test('a waiting freeze still names the page that was open, so the reviewer knows what was waiting', () => {
  const recorded = [];
  let now = 0;
  const stalls = createStallWatch({ record: (e) => recorded.push(e), now: () => now, resources: () => ({ cpu: 120, majflt: 0, invol: 0 }), pressure: () => ({}) });
  const res = { on: (ev, fn) => (res[ev] = fn) };
  stalls.middleware({ method: "GET", originalUrl: "/live-list?path=/" }, res, () => {});
  now = 9000;
  stalls.freeze(8800, now, { u: { cpu: 0, majflt: 0, invol: 0 }, p: {} });
  assert.equal(recorded[0].message, "Server froze for 8.8 s waiting, not working (120 ms of CPU) while answering GET /live-list");
  assert.equal(recorded[0].where, "GET /live-list");
});
