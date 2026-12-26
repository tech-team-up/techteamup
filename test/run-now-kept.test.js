import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask, importSeed, openDb } from '../src/db.js';
import { createTaskService } from '../src/tasks.js';
import { createSlots, writeLimit } from '../src/slots.js';
import { createRunGate } from '../src/agents/shared.js';
import { fakeAgent, quiet, seed, settling, tick, until } from './helpers.js';

// When the owner presses Run now on two waiting tasks, both start, but a Hermes restart can cut
// their turns off. The carry-on used to join the line again as the app's own work, at the very back,
// and an app release then rejoined the whole line in start-up order, leaving the owner's two Run now
// tasks 14th and 15th in line. Run now must start the task at once,
// ahead of everything, and stay that way until a turn of the task really ends.

function service({ limit = 1 } = {}) {
  const db = openDb(':memory:');
  importSeed(db, seed);
  writeLimit(db, limit);
  const adapter = fakeAgent();
  adapter.resolveUnknownRun = async (id) => {
    adapter.status[id] = { status: 'cancelled' };
    return { status: 'terminal' };
  };
  adapter.stopRun = async (id) => {
    adapter.status[id] = { status: 'cancelled' };
    return { run_id: id, status: 'stopping' };
  };
  // The session holds the brief (the turn did reach Hermes), so a lost turn carries on rather than replays.
  adapter.recentMessages = async () => [];
  const tasks = settling(createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10, slotsOn: true }));
  return { db, adapter, tasks };
}
const end = (h, id) => (h.status[id] = { status: 'completed' });
const lose = (h, id) => (h.status[id] = { status: 'unknown', admission_id: `adm-${id}`, execution_generation: 1 });
const runsFor = (h, db, ref) => h.runs.filter((r) => r.sessionId === getTask(db, ref).session_id);

test('Run now on the last task in a full line starts it at once, and a restart cutting its turn never sends it to the back', async (t) => {
  const { db, adapter, tasks } = service({ limit: 1 });
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Busy', brief: 'busy' });
  await tasks.create({ brand: 'SC', title: 'Ahead one', brief: 'ahead one' });
  await tasks.create({ brand: 'SC', title: 'Ahead two', brief: 'ahead two' });
  await tasks.create({ brand: 'SC', title: 'Email from Alice', brief: 'alice' });
  await tick(20);
  assert.deepEqual(tasks.slots.queue().map((q) => q.ref), ['SC-2', 'SC-3', 'SC-4'], 'the owner\'s task is last in line');

  const r = tasks.runNow('SC-4');
  assert.equal(r.let_through, true);
  await until(() => adapter.runs.some((x) => x.input === 'alice'));
  assert.equal(tasks.slots.placeOf(getTask(db, 'SC-4').id), null, 'out of the line');
  assert.deepEqual(tasks.slots.queue().map((q) => q.ref), ['SC-2', 'SC-3'], 'the rest keep their order');
  assert.ok(getTask(db, 'SC-4').run_now_at, 'Run now is kept on the task while its turn goes');

  // Hermes restarts and loses the turn: the carry-on goes at once, not behind SC-2 and SC-3.
  const before = runsFor(adapter, db, 'SC-4').length;
  lose(adapter, runsFor(adapter, db, 'SC-4').at(-1).id);
  await until(() => runsFor(adapter, db, 'SC-4').length === before + 1);
  assert.deepEqual(tasks.slots.queue().map((q) => q.ref), ['SC-2', 'SC-3'], 'it never rejoined the line');
  assert.equal(adapter.runs.some((x) => x.input === 'ahead one' || x.input === 'ahead two'), false, 'nobody else jumped in meanwhile');

  // The carried-on turn really ends: Run now has done its job and is cleared.
  end(adapter, runsFor(adapter, db, 'SC-4').at(-1).id);
  await until(() => getTask(db, 'SC-4').run_now_at == null);
});

test('a running task cut off by a Hermes restart takes its slot back at once instead of queueing as app work', async (t) => {
  const { db, adapter, tasks } = service({ limit: 1 });
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Running', brief: 'running' });
  await tasks.create({ brand: 'SC', title: 'Waiting', brief: 'waiting' });
  await tick(20);
  assert.deepEqual(tasks.slots.queue().map((q) => q.ref), ['SC-2']);
  lose(adapter, 'run_1');
  await until(() => runsFor(adapter, db, 'SC-1').length === 2);
  assert.deepEqual(tasks.slots.queue().map((q) => q.ref), ['SC-2'], 'the cut task went straight back, the waiting one still waits');
});

test('a turn Hermes itself reports cut by its shutdown takes its slot back at once too', async (t) => {
  const { db, adapter, tasks } = service({ limit: 1 });
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Running', brief: 'running' });
  await tasks.create({ brand: 'SC', title: 'Waiting', brief: 'waiting' });
  await tick(20);
  adapter.status.run_1 = { status: 'interrupted', error: 'Gateway shutdown interrupted the run.' };
  await until(() => runsFor(adapter, db, 'SC-1').length === 2);
  assert.deepEqual(tasks.slots.queue().map((q) => q.ref), ['SC-2'], 'the cut task went straight back, the waiting one still waits');
  assert.equal(adapter.runs.some((x) => x.input === 'waiting'), false);
});

test('Run now kept on a task makes its next wait go through at once, even with the limit reached and others ahead', async () => {
  const db = openDb(':memory:');
  writeLimit(db, 1);
  const slots = createSlots({ db, holders: () => [1], log: quiet });
  const waiting = slots.acquire({ id: 2, ref: 'T-2', priority: 'high' });
  let got = false;
  waiting.then(() => (got = true), () => {});
  await tick(5);
  assert.equal(got, false, 'a plain high-priority wait still waits for a slot');
  const release = await slots.acquire({ id: 3, ref: 'T-3', priority: 'low', run_now_at: Date.now() });
  assert.equal(typeof release, 'function', 'the Run now task went through past the limit and the line');
  slots.stop();
  await waiting.catch(() => {});
});

test('an app restart rejoins the line in the same order, not start-up order', async () => {
  const db = openDb(':memory:');
  importSeed(db, seed);
  writeLimit(db, 1);
  const mk = (n) => db.prepare("INSERT INTO tasks (ref, brand_id, title, brief, status, created_at, updated_at) VALUES (?, 1, ?, '', 'working', ?, ?)").run(`SC-${n}`, `T${n}`, Date.now(), Date.now()).lastInsertRowid;
  const ids = [mk(901), mk(902), mk(903)];
  const row = (id) => db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
  const one = createSlots({ db, holders: () => ['busy'], log: quiet });
  for (const id of ids) {
    one.acquire(row(id), { owner: false }).catch(() => {});
    await tick(2);
  }
  assert.deepEqual(one.queue().map((q) => q.taskId), ids);
  one.stop();
  // The app comes back and the waits rejoin in another order (start-up goes by task, not by place).
  const two = createSlots({ db, holders: () => ['busy'], log: quiet });
  for (const id of [...ids].reverse()) two.acquire(row(id), { owner: false }).catch(() => {});
  await tick(2);
  assert.deepEqual(two.queue().map((q) => q.taskId), ids, 'each kept its place');
  two.stop();
});

test('Hermes full: a start already waiting moves to the front of Hermes\' queue the moment Run now is pressed', async () => {
  const gate = createRunGate({ baseMs: 5, maxMs: 5, tickMs: 2 });
  let open = false;
  const order = [];
  const fn = (name) => async () => {
    if (!open) throw Object.assign(new Error('Too many concurrent runs'), { status: 429 });
    order.push(name);
    return name;
  };
  let pressed = false;
  const a = gate.run('owner', fn('owner first'));
  await tick(3);
  const b = gate.run('work', fn('work second'));
  const c = gate.run('work', fn('run now last'), { urgent: () => pressed });
  await tick(10);
  pressed = true;
  await tick(10);
  open = true;
  await Promise.all([a, b, c]);
  assert.equal(order[0], 'run now last', 'Run now went first in Hermes\' own queue');
});
