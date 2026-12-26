import { test } from 'node:test';
import assert from 'node:assert/strict';
import { importSeed, openDb } from '../src/db.js';
import { createTaskService } from '../src/tasks.js';
import { createApp } from '../src/server.js';
import { createSlots, routineKey, writeLimit } from '../src/slots.js';
import { inboxHtml, routineLineRow, runsHtml } from '../src/views.js';
import { fakeAgent, quiet, seed, settling, tick } from './helpers.js';

// Every row in the line gets the up / down arrows, however it was created. A routine run
// moves exactly like a task, its moved place is kept (through a restart too), and a later change
// to its routine's priority never undoes a run the owner moved by hand.

const SID = (n) => `cron_abc12${n}_20261029_1405${String(n).padStart(2, '0')}`;
const meta = (n, extra = {}) => ({ sessionId: SID(n), jobId: `abc12${n}`, typeId: n, title: `Routine ${n}`, href: `/type/${n}`, ...extra });
const task = (id, priority = 'normal') => ({ id, ref: `T-${id}`, priority });

function line({ limit = 1, held = [99], db = openDb(':memory:') } = {}) {
  writeLimit(db, limit);
  const holding = new Set(held);
  let clock = 1_000_000;
  const slots = createSlots({ db, holders: () => [...holding], log: quiet, now: () => (clock += 10) });
  // A routine run already holds the slots kept for routines, so routine runs wait.
  slots.routineBeat(meta(99));
  return { db, slots, holding };
}
const order = (slots) => slots.queue().map((w) => w.taskId);

test('a routine run moves up and down a mixed line like a task, and the move decides who starts next', async () => {
  const { slots, holding } = line();
  const started = [];
  slots.acquire(task(1)).then((rel) => (started.push(1), rel())).catch(() => {});
  slots.acquire(task(2)).then((rel) => (started.push(2), rel())).catch(() => {});
  await tick(2);
  const r = slots.routineAsk(meta(1));
  r.wait.then(() => started.push('r1')).catch(() => {});
  await tick(2);
  const rk = routineKey(SID(1));
  assert.deepEqual(order(slots), [1, 2, rk]);
  assert.equal(slots.moveInLine(rk, 'down'), null, 'already last');
  assert.equal(slots.moveInLine(rk, 'up').position, 2);
  assert.deepEqual(order(slots), [1, rk, 2]);
  slots.moveInLine(rk, 'up');
  assert.deepEqual(order(slots), [rk, 1, 2]);
  assert.equal(slots.moveInLine(rk, 'up'), null, 'already first');
  // A task moves past the routine run the same way.
  slots.moveInLine(1, 'up');
  assert.deepEqual(order(slots), [1, rk, 2]);
  slots.moveInLine(1, 'down');
  assert.deepEqual(order(slots), [rk, 1, 2]);
  holding.clear();
  slots.routineEnd(SID(99));
  slots.pump();
  await tick(10);
  assert.equal(started[0], 'r1', 'the routine run moved to the top starts first');
  slots.stop();
});

test("a moved routine run keeps its place through a restart of the app; it is forgotten once it gets a slot", async () => {
  const db = openDb(':memory:');
  const a = line({ db });
  a.slots.acquire(task(1)).catch(() => {});
  a.slots.acquire(task(2)).catch(() => {});
  await tick(2);
  a.slots.routineAsk(meta(1)).wait.catch(() => {});
  await tick(2);
  const rk = routineKey(SID(1));
  a.slots.moveInLine(rk, 'up');
  a.slots.moveInLine(rk, 'up');
  assert.deepEqual(order(a.slots), [rk, 1, 2]);
  const kept = db.prepare('SELECT * FROM routine_line WHERE key = ?').get(rk);
  assert.ok(Number.isFinite(kept.line_key));
  assert.equal(kept.moved, 1);
  a.slots.stop();
  // The app restarts: the tasks rejoin with their kept keys, the routine run with its next poll.
  const b = line({ db });
  b.slots.acquire({ ...task(1), line_key: db.prepare('SELECT line_key FROM tasks WHERE id = 1').get()?.line_key ?? null }).catch(() => {});
  b.slots.acquire(task(2)).catch(() => {});
  await tick(2);
  b.slots.routineAsk(meta(1)).wait.catch(() => {});
  await tick(2);
  assert.equal(order(b.slots)[0], rk, 'the routine run is back at the place it was moved to');
  b.holding.clear();
  b.slots.routineEnd(SID(99));
  b.slots.pump();
  await tick(10);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM routine_line').get().n, 0, 'its kept place goes once it has a slot');
  b.slots.stop();
});

test("changing the routine's priority re-places its runs, except one the owner moved by hand", async () => {
  const { slots } = line();
  slots.acquire(task(1, 'high')).catch(() => {});
  slots.acquire(task(2, 'normal')).catch(() => {});
  await tick(2);
  slots.routineAsk(meta(1)).wait.catch(() => {});
  slots.routineAsk(meta(2, { typeId: 1 })).wait.catch(() => {});
  await tick(2);
  const r1 = routineKey(SID(1));
  const r2 = routineKey(SID(2));
  assert.deepEqual(order(slots), [1, 2, r1, r2]);
  // The owner moves r2 past r1 and task 2: it stays Normal (all three were Normal).
  slots.moveInLine(r2, 'up');
  slots.moveInLine(r2, 'up');
  assert.deepEqual(order(slots), [1, r2, 2, r1]);
  // Later the routine goes Low: r1 drops, r2 (moved by hand) holds where he put it.
  slots.routineReprioritise(1, 'low');
  assert.deepEqual(order(slots), [1, r2, 2, r1]);
  slots.routineReprioritise(1, 'high');
  assert.deepEqual(order(slots), [1, r1, r2, 2], 'only the run he did not move follows the routine priority (High, behind the High task that waited first)');
  slots.stop();
});

test('In line list and Runs and limits: a routine run row has the arrows to its own route, ends greyed', () => {
  const rows = [
    { position: 1, count: 2, held: false, routine: { title: 'Inbox tidy', href: '/type/7', sessionId: 'cron_ab12_2026' } },
    { position: 2, count: 2, held: false, routine: { title: 'Sites inbox', href: '/type/8', sessionId: 'cron_cd34_2026' } },
  ];
  const first = routineLineRow(rows[0]);
  assert.match(first, /<div class="line-ctl"><form class="slotctl line-go"[^>]*action="\/runs\/routine\/cron_ab12_2026\/run-now"/);
  assert.match(first, /<form class="slotctl line-move" method="post" action="\/runs\/routine\/cron_ab12_2026\/line"/);
  assert.match(first, /value="up"[^>]*disabled/, 'first: up greyed');
  assert.doesNotMatch(first, /value="down"[^>]*disabled/);
  const last = routineLineRow(rows[1]);
  assert.match(last, /value="down"[^>]*disabled/, 'last: down greyed');
  assert.doesNotMatch(last, /value="up"[^>]*disabled/);
  // Mixed In line list on the Working tab: the task row and the routine row both carry arrows.
  const html = inboxHtml({ groups: { working: [] }, counts: {}, tab: 'working', lineRoutines: rows });
  assert.equal((html.match(/class="slotctl line-move"/g) || []).length, 2);
  const runs = runsHtml({
    period: 'today',
    slots: { limit: 1, used: 1, allowance: null, waiting: [
      { kind: 'task', ref: 'SYS-1', title: 'A task', href: '/t/SYS-1', position: 1, priorityLabel: 'Normal', since: Date.now(), cost: 0, runNow: '/t/SYS-1/run-now', line: '/t/SYS-1/line' },
      { kind: 'routine', title: 'Inbox routine', href: '/type/7', position: 2, priorityLabel: 'Normal', since: Date.now(), cost: 0, runNow: '/runs/routine/cron_a_1/run-now' },
    ] },
    live: [], used: [], accounts: [], total: { cost: 0, tokens: 0 },
  });
  assert.match(runs, /action="\/t\/SYS-1\/line"/);
  assert.match(runs, /action="\/runs\/routine\/cron_a_1\/line"/);
});

test('POST /runs/routine/:sid/line moves a waiting routine run; a run not in line is refused', async (t) => {
  const db = openDb(':memory:');
  importSeed(db, seed);
  writeLimit(db, 1);
  const adapter = fakeAgent();
  const tasks = settling(createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10, slotsOn: true }));
  // No login layer here: this checks the route itself (the owner pages sit behind the login).
  const app = createApp({ db, tasks, adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    tasks.slots?.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const s = tasks.slots;
  // A routine run holds the only slot (the one kept for routines); two routine runs wait.
  s.routineBeat(meta(9));
  await tick(2);
  s.routineAsk(meta(1)).wait.catch(() => {});
  s.routineAsk(meta(2)).wait.catch(() => {});
  await tick(2);
  const r2 = routineKey(SID(2));
  assert.equal(s.placeOf(r2).position, 2);
  const res = await fetch(`${base}/runs/routine/${SID(2)}/line`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ move: 'up' }) });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { session_id: SID(2), moved: true, position: 1, priority: 'normal' });
  assert.equal(s.placeOf(r2).position, 1);
  const gone = await fetch(`${base}/runs/routine/cron_nope_20261029_140500/line`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ move: 'up' }) });
  assert.equal(gone.status, 400);
});
