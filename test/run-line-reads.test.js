// The app froze for over a second with no page open. Under Hold all work, the workers' poll (every
// 20 s) asked "is a run of this routine waiting in line?" for each scheduled check it follows (400
// live), and each ask built the whole run line, which read every waiting task's full row several
// times (holding() per entry, four times over). One held task in line made that ~2,000 task reads in
// one unbroken stretch. The poll now asks the line's waits alone, the line reads each waiting task
// once, and the poll gives the thread back between tasks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { getTask, importSeed, openDb } from '../src/db.js';
import { createTaskService } from '../src/tasks.js';
import { createWorkers } from '../src/workers.js';
import { fakeAgent, quiet, seed, tick } from './helpers.js';

// Counts reads of the full task row (getTaskById / getTaskByRef / the lists' TASK_SELECT).
function countTaskReads(db) {
  const seen = new WeakSet();
  const counter = { n: 0 };
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const st = prepare(sql);
    if (!seen.has(st) && /AS used_cost/.test(sql)) {
      seen.add(st);
      for (const m of ['get', 'all']) {
        const f = st[m].bind(st);
        st[m] = (...a) => {
          counter.n++;
          return f(...a);
        };
      }
    }
    return st;
  };
  return counter;
}

async function heldLine(t) {
  const db = openDb(':memory:');
  importSeed(db, seed);
  const reads = countTaskReads(db);
  const adapter = fakeAgent();
  const tasks = createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 60_000, slotsOn: true });
  t.after(() => tasks.stop());
  const made = [];
  for (let i = 0; i < 3; i++) made.push(getTask(db, (await tasks.create({ brand: 'SYS', project: 'Platform', title: `Waiting ${i}`, brief: 'b', start: false })).ref));
  await tasks.holdOn({ note: 'test' });
  const stops = [];
  for (const m of made) {
    const ctrl = new AbortController();
    stops.push(ctrl);
    tasks.slots.acquire({ id: m.id, ref: m.ref, priority: 'normal' }, { signal: ctrl.signal }).catch(() => {});
  }
  const ask = tasks.slots.routineAsk({ sessionId: 'cron_job7_20261207_0825', jobId: 'job7', typeId: null, title: 'Routine', href: '/runs' });
  ask.wait?.catch?.(() => {});
  t.after(() => stops.forEach((c) => c.abort()));
  await tick(5);
  return { db, tasks, reads, made };
}

test('asking whether a routine waits in line reads no task, however many tasks are held in line', async (t) => {
  const { tasks, reads } = await heldLine(t);
  assert.equal(tasks.slots.queue().filter((w) => !w.routine).length, 3, 'three held tasks in line');
  reads.n = 0;
  for (let i = 0; i < 400; i++) {
    assert.equal(tasks.slots.routineWaiting('job7'), true);
    assert.equal(tasks.slots.routineWaiting('other'), false);
  }
  assert.equal(reads.n, 0, `${reads.n} task reads for 800 asks`);
});

test('the line reads each held task once, not once per field it shows', async (t) => {
  const { tasks, reads } = await heldLine(t);
  reads.n = 0;
  const line = tasks.slots.queue();
  const held = line.filter((w) => !w.routine);
  assert.equal(held.length, 3);
  assert.ok(held.every((w) => w.allHeld && w.held && w.heldBy === null), 'each held by Hold all work, as before');
  assert.ok(reads.n <= held.length, `${reads.n} task reads for ${held.length} waiting tasks`);
});

test("the workers' poll asks the line's waits, not the whole line, for each scheduled check", () => {
  const src = fs.readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const line = src.split('\n').find((l) => /^\s*cronWaiting:/.test(l));
  assert.ok(line, 'the workers are given cronWaiting');
  assert.match(line, /routineWaiting\(/);
  assert.doesNotMatch(line, /queue\(/);
});

test("the workers' poll gives the thread back between tasks", async (t) => {
  const db = openDb(':memory:');
  importSeed(db, seed);
  const adapter = { ...fakeAgent(), children: undefined };
  const tasks = createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 60_000 });
  t.after(() => tasks.stop());
  let yielded = false;
  const saw = [];
  const workers = createWorkers({ db, adapter, log: quiet, claudeDir: '/nonexistent', codexDir: '/nonexistent', cronWaiting: () => (saw.push(yielded), false) });
  for (let i = 0; i < 3; i++) {
    const m = await tasks.create({ brand: 'SYS', project: 'Platform', title: `Watched ${i}`, brief: 'b', start: false });
    workers.attach(m.ref, { kind: 'cron_job', id: `00000000000${i}`, title: 'Watch' });
  }
  await tick(20); // the refresh each attach starts
  saw.length = 0;
  setImmediate(() => (yielded = true));
  await workers.tick();
  assert.ok(saw.length >= 3, 'each scheduled check is asked about');
  assert.equal(saw[0], false, 'the first task is refreshed straight away');
  assert.equal(saw[2], true, 'the third task is refreshed after the thread was given back');
});
