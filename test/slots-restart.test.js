import { test } from 'node:test';
import assert from 'node:assert/strict';
import { importSeed, openDb } from '../src/db.js';
import { createSlots, routineKey, writeHelperLimit, writeHelpersPerTask, writeLimit, writeRoutineLimit, AWAY_MS, HELPER_LEASE_MS, ROUTINE_LEASE_MS, SETTLE_MS } from '../src/slots.js';
import { quiet, seed, tick } from './helpers.js';

// A restart of the app (every release) lets nothing more through than the limits: what held a slot
// holds it still, and what waited keeps its place. Each `restart()` is a new process on the same
// database, with the runs on the agent's side carrying on.

const meta = (n) => ({ sessionId: `cron_job${n}_20261226_1000`, jobId: `job${n}`, typeId: n, title: `Routine ${n}`, href: `/type/${n}`, priority: 'normal' });
const task = (id) => ({ id, ref: `T-${id}`, priority: 'normal' });

function app({ limit = 6, routines = 2, helpers = null, perTask = null, tasks = [], attached = [] } = {}) {
  const db = openDb(':memory:');
  writeLimit(db, limit);
  writeRoutineLimit(db, routines);
  if (helpers) writeHelperLimit(db, helpers);
  if (perTask) writeHelpersPerTask(db, perTask);
  let clock = 1_000_000_000;
  const running = new Set(tasks);
  const a = {
    db,
    running,
    advance: (ms) => (clock += ms),
    boot() {
      a.slots = createSlots({ db, holders: () => [...running], helpers: () => attached.reduce((n, w) => n + w.n, 0), helperTasks: () => attached, log: quiet, now: () => clock, tickMs: 3_600_000 });
      a.slots.start();
      return a.slots;
    },
    // away: how long the app was down. crash: no clean stop.
    restart({ away = 5000, crash = false } = {}) {
      if (!crash) a.slots.stop();
      clock += away;
      return a.boot();
    },
  };
  a.boot();
  return a;
}
const asks = async (slots, ...ns) => {
  const out = ns.map((n) => slots.routineAsk(meta(n)));
  await tick(2);
  return out.map((r) => slots.routineHeld(r.key));
};
const lineOf = (slots) => slots.queue().map((w) => w.taskId);

test('a restart with routines running and waiting: the waiting ones stay in line, in the same order, until a running one ends', async (t) => {
  const a = app({ routines: 2 });
  t.after(() => a.slots.stop());
  assert.deepEqual(await asks(a.slots, 1, 2), [true, true]);
  for (const n of [3, 4, 5]) {
    await asks(a.slots, n);
    a.advance(10);
  }
  for (const crash of [false, true, false]) {
    const s = a.restart({ crash });
    assert.equal(s.status().routinesUsed, 2, 'still counted from the first moment, before any beat');
    // The waiting runs' next polls come first, last in line first.
    assert.deepEqual(await asks(s, 5, 4, 3), [false, false, false]);
    assert.deepEqual(lineOf(s), [3, 4, 5].map((n) => routineKey(meta(n).sessionId)), 'each at its own place, not in polling order');
    s.routineBeat(meta(1));
    s.routineBeat(meta(2));
    assert.equal(s.status().routinesUsed, 2, 'their beats add nothing');
  }
  a.slots.routineEnd(meta(1).sessionId);
  await tick(2);
  assert.equal(a.slots.routineHeld(routineKey(meta(3).sessionId)), true, 'the first in line goes');
  assert.equal(a.slots.status().routinesUsed, 2);
});

test('tasks do not take the routine runs\' slots after a restart either, and the owner\'s message still goes at once', async (t) => {
  const a = app({ limit: 4, routines: 2, tasks: [1, 2] });
  t.after(() => a.slots.stop());
  await asks(a.slots, 1, 2);
  const s = a.restart();
  let went = false;
  const wait = s.acquire(task(3)).then((release) => ((went = true), release));
  await tick(2);
  assert.equal(went, false, '2 tasks and 2 routine runs are the limit of 4');
  (await s.acquire(task(4), { owner: true, force: true }))();
  a.running.delete(1);
  s.pump();
  (await wait)();
  assert.equal(went, true);
});

test('a run that ended while the app was down gives its slot up once it misses its beats', async (t) => {
  const a = app({ routines: 1 });
  t.after(() => a.slots.stop());
  await asks(a.slots, 1);
  const s = a.restart();
  assert.deepEqual(await asks(s, 2), [false]);
  a.advance(ROUTINE_LEASE_MS + 1);
  s.routineAsk(meta(2)); // it polls all along
  await tick(2);
  assert.deepEqual(await asks(s, 2), [true]);
  assert.equal(a.restart().status().routines.map((r) => r.title).join(), 'Routine 2', 'and is not taken up again by the next start');
});

test('helpers and places given to a call are still counted after a restart, in all and per task', async (t) => {
  const a = app({ limit: 10, helpers: 5, perTask: 3 });
  t.after(() => a.slots.stop());
  a.slots.helperAsk({ parent: 'p7', taskId: 7, n: 2 });
  a.slots.helperStart({ parent: 'p7', child: 'c1' });
  a.slots.helperStart({ parent: 'p7', child: 'c2' });
  a.slots.helperAsk({ parent: 'p8', taskId: 8, n: 1 });
  const s = a.restart();
  assert.equal(s.helpersHeld(), 3);
  assert.match(s.helperAsk({ parent: 'p7', taskId: 7, n: 2 }).why, /already running 2 of its 3/);
  assert.match(s.helperAsk({ parent: 'p9', taskId: 9, n: 3 }).why, /3 of 5 already running/);
  s.helperStart({ parent: 'p8', child: 'c3' });
  assert.equal(s.helpersHeld(), 3, 'the helper takes the place given before the restart');
  s.helperBeat({ live: ['c1', 'c3'] });
  s.helperBeat({ live: ['c3'] });
  assert.equal(s.helpersHeld(), 2, 'c1 was listed and is gone; c2 has not been listed yet');
  a.advance(HELPER_LEASE_MS + 1);
  s.expireHelpers();
  assert.equal(a.restart().helpersHeld(), 0);
});

test('after a long time away, or with no record, routine runs wait until everything running has had time to beat', async (t) => {
  const long = app({ routines: 2, limit: 4 });
  t.after(() => long.slots.stop());
  const none = app({ routines: 2, limit: 4 });
  t.after(() => none.slots.stop());
  none.db.prepare("DELETE FROM meta WHERE key IN ('slot_holds', 'slots_alive_at')").run();
  importSeed(none.db, seed);
  none.db.prepare("INSERT INTO tasks (ref, title, brand_id, status, created_at, updated_at) SELECT 'T-1', 'x', id, 'done', 1, 1 FROM brands LIMIT 1").run();
  none.db.prepare("INSERT INTO task_runs (task_id, run_id, status, kind, created_at) SELECT id, 'r', 'completed', 'start', 1 FROM tasks LIMIT 1").run();
  for (const [a, go] of [[long, () => long.restart({ away: AWAY_MS + 1000 })], [none, () => none.boot()]]) {
    const s = go();
    assert.deepEqual(await asks(s, 5), [false], 'a free-looking slot is not given yet');
    // Two that went ahead without an answer while the app was away report in.
    s.routineBeat(meta(3));
    s.routineBeat(meta(4));
    // Two slots stay kept for routines: tasks have the other two.
    a.running.add(1);
    let went = 0;
    s.acquire(task(2)).then((release) => (went++, a.running.add(2), release()));
    await tick(2);
    s.acquire(task(3)).then(() => went++, () => {});
    await tick(2);
    assert.equal(went, 1);
    a.advance(SETTLE_MS + 1);
    assert.deepEqual(await asks(s, 5), [false], 'and now both are known to be taken');
    s.routineEnd(meta(3).sessionId);
    await tick(2);
    s.routineEnd(meta(4).sessionId);
    assert.deepEqual(await asks(s, 5), [true]);
  }
});

test('after a long time away a run written down that never beats again gives its slot up within that first minute', async (t) => {
  const a = app({ routines: 1 });
  t.after(() => a.slots.stop());
  await asks(a.slots, 1);
  const s = a.restart({ away: 3_600_000 });
  assert.deepEqual(await asks(s, 2), [false]);
  a.advance(SETTLE_MS + 1);
  s.expireRoutines();
  await tick(2);
  assert.deepEqual(await asks(s, 2), [true]);
});

test('after a long time away helpers attached to tasks count until the agent says what it runs', (t) => {
  const a = app({ limit: 10, helpers: 4, perTask: 3, attached: [{ taskId: 7, n: 3 }] });
  t.after(() => a.slots.stop());
  const s = a.restart({ away: AWAY_MS + 1000 });
  assert.match(s.helperAsk({ parent: 'p7', taskId: 7, n: 1 }).why, /already running 3 of its 3/);
  assert.match(s.helperAsk({ parent: 'p8', taskId: 8, n: 2 }).why, /3 of 4 already running/);
});

test('a new install starts its first routine run at once', async (t) => {
  const a = app({ routines: 1 });
  t.after(() => a.slots.stop());
  assert.deepEqual(await asks(a.slots, 1), [true]);
});

test('a run still in line that beats went ahead without an answer: it takes a slot', async (t) => {
  const a = app({ routines: 1 });
  t.after(() => a.slots.stop());
  await asks(a.slots, 1, 2);
  assert.deepEqual(a.slots.routineBeat(meta(2)), { admitted: true });
  await tick(2);
  assert.equal(a.slots.status().routinesUsed, 2);
  assert.deepEqual(lineOf(a.slots), []);
});
