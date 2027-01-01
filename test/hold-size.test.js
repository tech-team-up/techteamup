// Hold all work switched on and off with many tasks going. Switching it off with about 45 tasks held
// froze the app for 1.5 s: every task carried on in one unbroken stretch, and each one joining or
// leaving the run line read the hold of every other waiting task in full and announced every one of
// them again. The work now goes up with the number of tasks, not its square, and the thread is given
// back between tasks; what each is owed is written down first, so a restart halfway loses none.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask, importSeed, openDb } from '../src/db.js';
import { createTaskService } from '../src/tasks.js';
import { workHold } from '../src/workhold.js';
import { pauseNote } from '../src/pause.js';
import { writeLimit } from '../src/slots.js';
import { fakeAgent, quiet, seed, tick, until } from './helpers.js';

const N = 40;

// Counts reads of the full task row, and the most of them in one turn of the event loop.
function countReads(db) {
  const c = { n: 0, most: 0, here: 0, on: true };
  const seen = new WeakSet();
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const st = prepare(sql);
    if (!seen.has(st) && /AS used_cost/.test(sql)) {
      seen.add(st);
      const get = st.get.bind(st);
      st.get = (...a) => {
        c.n++;
        c.most = Math.max(c.most, ++c.here);
        return get(...a);
      };
    }
    return st;
  };
  const turn = () => {
    c.here = 0;
    if (c.on) setImmediate(turn);
  };
  turn();
  c.reset = () => Object.assign(c, { n: 0, most: 0, here: 0 });
  return c;
}

let made = 0;
function service(db, log = quiet) {
  const adapter = fakeAgent();
  // Run ids stay unique across the two apps a restart test starts on one database.
  adapter.startRun = async ({ input, sessionId }) => {
    const id = `r${++made}`;
    await tick(5); // the agent takes a moment to answer, as a real one does
    adapter.runs.push({ id, input, sessionId });
    adapter.status[id] = { status: 'running' };
    return id;
  };
  adapter.stopRun = async (id) => {
    adapter.status[id] = { status: 'cancelled' };
    return { status: 'stopping' };
  };
  adapter.pauseJob = async () => {};
  adapter.resumeJob = async () => {};
  const tasks = createTaskService({ db, adapter, baseUrl: 'https://app.test', log, pollMs: 10, slotsOn: true, workersRunning: async () => (await tick(30), false) });
  const alive = setInterval(() => {}, 1000);
  const stop = tasks.stop;
  tasks.stop = () => {
    clearInterval(alive);
    return stop();
  };
  return { adapter, tasks };
}

// n tasks, each with a turn going.
async function going(t, n = N) {
  const db = openDb(':memory:');
  importSeed(db, seed);
  const reads = countReads(db);
  const s = service(db);
  t.after(() => {
    reads.on = false;
    return s.tasks.stop();
  });
  const refs = [];
  for (let i = 0; i < n; i++) refs.push((await s.tasks.create({ brand: 'SC', title: `Going ${i}`, brief: 'b', start: false })).ref);
  const run = db.prepare("INSERT INTO task_runs (run_id, task_id, kind, input, status, created_at) VALUES (?, ?, 'start', 'b', 'running', ?)");
  refs.forEach((ref, i) => {
    run.run(`going_${i}`, getTask(db, ref).id, Date.now());
    s.adapter.status[`going_${i}`] = { status: 'running' };
  });
  s.tasks.resume();
  return { db, reads, refs, ...s };
}

// All of them held, their turns stopped and the stop-only turns over.
async function held(t, n = N) {
  const s = await going(t, n);
  await s.tasks.holdOn({ note: 'test' });
  await until(() => s.adapter.runs.length === n, 8000);
  for (const r of s.adapter.runs) s.adapter.status[r.id] = { status: 'completed' };
  await until(() => s.db.prepare("SELECT COUNT(*) AS n FROM task_runs WHERE status = 'running'").get().n === 0, 8000);
  await until(() => s.refs.every((ref) => !getTask(s.db, ref).stopping), 8000);
  s.adapter.runs.length = 0;
  return s;
}
const waitingOrGoing = (s, ref) => !!s.tasks.slots.placeOf(getTask(s.db, ref).id) || !!s.tasks.activeRun(getTask(s.db, ref).id);

test('switching the hold off gives the thread back between tasks, and the work grows with the tasks, not their square', async (t) => {
  const s = await held(t);
  const told = { n: 0 };
  s.tasks.hub.on('any', () => told.n++);
  s.reads.reset();
  const r = await s.tasks.holdOff({ via: 'owner' });
  await tick(50);
  assert.deepEqual(r.resumed, s.refs, 'every one carries on, in the order they always did');
  await until(() => s.refs.every((ref) => waitingOrGoing(s, ref)), 3000); // each is going or in the line
  assert.ok(s.reads.most <= 60, `${s.reads.most} full task reads in one stretch`);
  assert.ok(s.reads.n <= N * 30, `${s.reads.n} full task reads to let ${N} tasks carry on`);
  assert.ok(told.n <= N * 12, `${told.n} changes announced for ${N} tasks`);
});

test('the slots go to the first held tasks in the order they were held, ahead of work that joined the line meanwhile', async (t) => {
  const s = await held(t, 12);
  writeLimit(s.db, 4);
  // A routine's note starts a turn of the app's own: it waits in the line, behind the owner's tasks.
  const other = (await s.tasks.create({ brand: 'SC', title: 'Noted meanwhile', brief: 'b', start: false })).ref;
  s.db.prepare("INSERT INTO task_runs (run_id, task_id, kind, input, status, created_at, ended_at) VALUES ('old', ?, 'start', 'b', 'completed', 1, 2)").run(getTask(s.db, other).id);
  await s.tasks.note(other, 'found this', { source: 'Monitor' });
  await tick(30);
  assert.ok(s.tasks.slots.placeOf(getTask(s.db, other).id), 'it waits in the line');
  // One of them has a scheduled check, which the agent takes a moment to turn back on.
  s.db.prepare("UPDATE tasks SET paused_note = json_set(paused_note, '$.checks', json('[\"job1\"]')) WHERE ref = ?").run(s.refs[1]);
  s.adapter.resumeJob = () => tick(20);
  // And one had a helper going, which is looked at on the agent's host before the task carries on.
  s.db.prepare("UPDATE tasks SET paused_note = json_set(paused_note, '$.workers', json('[{\"n\":1,\"title\":\"Helper\"}]')) WHERE ref = ?").run(s.refs[2]);
  await s.tasks.holdOff({});
  await until(() => s.adapter.runs.length === 4, 3000);
  const order = s.adapter.runs.map((r) => s.db.prepare('SELECT ref FROM tasks WHERE session_id = ?').get(r.sessionId).ref);
  assert.deepEqual(order, s.refs.slice(0, 4));
  const line = s.tasks.slots.queue().map((q) => q.ref);
  assert.deepEqual(line, [...s.refs.slice(4), other]);
  const kept = s.db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE line_key IS NOT NULL AND slot_wait_since IS NULL').get().n;
  assert.equal(kept, 0, 'no place kept for a task that is not waiting');
});

test('the app stopping halfway through switching off: the next start carries on with all the rest', async (t) => {
  const s = await held(t, 20);
  void s.tasks.holdOff({}).catch(() => {});
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  const left = s.refs.filter((ref) => getTask(s.db, ref).paused_at);
  assert.ok(left.length > 0 && left.length < 20, `${left.length} of 20 still held when it stopped`);
  s.tasks.stop();
  await tick(30);
  assert.equal(workHold(s.db), null);
  const next = service(s.db);
  t.after(() => next.tasks.stop());
  for (const r of s.adapter.runs) next.adapter.status[r.id] = { status: 'running' };
  next.tasks.resume();
  await next.tasks.wakeHold();
  const again = { ...s, ...next };
  await until(() => s.refs.every((ref) => waitingOrGoing(again, ref)), 3000).catch(() => {});
  const missed = s.refs.filter((ref) => getTask(s.db, ref).paused_at || !waitingOrGoing(again, ref));
  assert.deepEqual(missed, [], 'none is left held or forgotten');
});

test('a task let go but stopped before its turn was written down carries on at the next start', async (t) => {
  const s = await held(t, 2);
  const id = getTask(s.db, s.refs[0]).id;
  s.db.prepare("UPDATE tasks SET paused_note = json_set(paused_note, '$.checks', json('[\"job1\"]')) WHERE id = ?").run(id);
  // Its scheduled check is being turned back on when the app stops.
  s.adapter.resumeJob = () => new Promise(() => {});
  void s.tasks.holdOff({}).catch(() => {});
  await tick(30);
  assert.equal(getTask(s.db, s.refs[0]).paused_at, null, 'no longer held');
  s.tasks.stop();
  const next = service(s.db);
  t.after(() => next.tasks.stop());
  const back = [];
  next.adapter.resumeJob = async (j) => back.push(j);
  next.tasks.resume();
  await next.tasks.wakeHold();
  await until(() => next.adapter.runs.length === 2, 3000);
  assert.deepEqual(back, ['job1'], 'its check is turned back on');
  assert.ok(next.adapter.runs.every((r) => /Resumed: .*Hold all work has ended/.test(r.input)));
  await tick(30);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE carry_on IS NOT NULL').get().n, 0, 'nothing owed once it goes');
});

test('switched on again while the last ones were still being let go: the rest stay held by the new hold', async (t) => {
  const s = await held(t, 20);
  const off = s.tasks.holdOff({});
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  await tick(2);
  await s.tasks.holdOn({ note: 'again' });
  await off;
  const h = workHold(s.db);
  const still = s.refs.filter((ref) => getTask(s.db, ref).paused_at);
  assert.ok(still.length > 0);
  for (const ref of still) assert.equal(pauseNote(getTask(s.db, ref)).hold, h.since, `${ref} belongs to the new hold`);
  await until(() => s.refs.every((ref) => !s.tasks.activeRun(getTask(s.db, ref).id) || s.tasks.activeRun(getTask(s.db, ref).id).kind === 'pause'), 3000);
  const r = await s.tasks.holdOff({});
  for (const ref of still) assert.ok(r.resumed.includes(ref), `${ref} carries on when that one ends`);
});

test('switching the hold on gives the thread back between tasks too, and stops them all', async (t) => {
  const s = await going(t);
  s.reads.reset();
  const r = await s.tasks.holdOn({ note: 'test' });
  assert.deepEqual(r.stopped, s.refs);
  await until(() => s.adapter.runs.length === N, 8000);
  assert.ok(s.adapter.runs.every((x) => /STOP ALL WORK/.test(x.input)));
  assert.ok(s.reads.most <= 60, `${s.reads.most} full task reads in one stretch`);
});

test('a task joining the line reads no other waiting task in full and announces each once', async (t) => {
  const s = await going(t, 0);
  writeLimit(s.db, 1);
  const joined = [];
  for (let i = 0; i < 30; i++) joined.push(getTask(s.db, (await s.tasks.create({ brand: 'SC', title: `Joins ${i}`, brief: 'b', start: false })).ref));
  const told = new Map();
  s.tasks.hub.on('any', (m) => m.type === 'task' && told.set(m.taskId, (told.get(m.taskId) || 0) + 1));
  s.reads.reset();
  const got = joined.map((m) => s.tasks.slots.acquire(m, { owner: true }));
  for (const g of got) g.catch(() => {});
  (await got[0])();
  await tick(20);
  assert.equal(s.reads.n, 0, `${s.reads.n} full task reads`);
  assert.ok(Math.max(...told.values()) <= 4, `one task was announced ${Math.max(...told.values())} times`);
  assert.equal(told.size, 29, 'every waiting task hears that the line moved');
});

test('a task resumed while its stop waits for its moment is not told to stop afterwards', async (t) => {
  const s = await going(t, 12);
  await s.tasks.holdOn({ note: 'test' });
  // Every stop is asked for in the same moment, so they wait for one another.
  await until(() => s.adapter.runs.length >= 2, 8000);
  await s.tasks.resumeTask(s.refs[11], { via: 'owner' });
  const sid = getTask(s.db, s.refs[11]).session_id;
  await until(() => s.adapter.runs.some((r) => r.sessionId === sid), 3000);
  await tick(200);
  const said = s.adapter.runs.filter((r) => r.sessionId === sid).map((r) => r.input);
  const resumed = said.findIndex((x) => /Resumed:/.test(x));
  assert.ok(!said.slice(resumed + 1).some((x) => resumed >= 0 && /STOP ALL WORK/.test(x)), said.join('\n---\n').slice(0, 400));
});
