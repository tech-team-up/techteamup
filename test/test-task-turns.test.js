// The app never puts the assistant to work on a test task by itself. Test tasks (task_create
// test=true) are hidden from the owner, so nobody ever approves one left in review: the open-task
// review found it due and started a turn on it every day, and one filed without a start got its brief
// run after a quarter of an hour ("never started"). A worker ending, a delay running out or a restart
// did the same. Only words typed in the check's own signed-in browser run on one, and what follows
// directly from that turn (one carry-on, one status nudge).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { createReview, dueReason, findDue, IDLE_MS, NEVER_STARTED_MS, STALE_MS, UNANSWERED_MS, WAITING_FALLBACK_MS } from '../src/stale.js';
import { kept, quiet, setup, tick, until, WAIT } from './helpers.js';

const HOUR = 3600_000;
const age = (db, ref, ms) => db.prepare('UPDATE tasks SET created_at = ?, updated_at = ?, needs_at = CASE WHEN needs_at IS NULL THEN NULL ELSE ? END WHERE ref = ?').run(Date.now() - ms, Date.now() - ms, Date.now() - ms, ref);
const runs = (db, ref) => db.prepare('SELECT kind FROM task_runs WHERE task_id = ? ORDER BY created_at, rowid').all(getTask(db, ref).id).map((r) => r.kind);
const REVIEW = { status: 'review', result: 'Checked', purpose: 'Test only', next_step: 'nothing' };

// The same task twice, one flagged as a test: each case shows the real one is still picked up.
async function pair(t, brief = 'Do the work') {
  const f = setup();
  t.after(() => f.tasks.stop());
  const real = (await f.tasks.create({ brand: 'SC', title: 'Real work', brief, start: false })).ref;
  const probe = (await f.tasks.create({ brand: 'SC', title: 'Test: live check', brief, start: false, test: true })).ref;
  return { ...f, real, probe };
}
const both = (f, args) => { for (const ref of [f.real, f.probe]) f.tasks.update(ref, typeof args === 'function' ? args() : args); };

for (const [name, code, make] of [
  ['left in review', 'unreviewed', (f) => { both(f, REVIEW); for (const r of [f.real, f.probe]) age(f.db, r, UNANSWERED_MS + HOUR); }],
  ['with an unanswered question', 'unanswered', (f) => { both(f, { status: 'needs_you', needs: 'Pick one', options: ['A', 'B'] }); for (const r of [f.real, f.probe]) age(f.db, r, UNANSWERED_MS + HOUR); }],
  ['Working and never started', 'never_started', (f) => { both(f, { summary: 'Filed' }); for (const r of [f.real, f.probe]) age(f.db, r, NEVER_STARTED_MS + 1000); }],
  ['Working for four hours', 'working_review', (f) => { both(f, { summary: 'Going' }); for (const r of [f.real, f.probe]) age(f.db, r, STALE_MS + HOUR); }],
  ['Waiting past its check time', 'check_at', (f) => { both(f, () => ({ status: 'waiting', ...WAIT() })); f.db.prepare('UPDATE tasks SET check_at = ?').run(Date.now() - HOUR); }],
  ['Waiting past its give-up date', 'give_up', (f) => { both(f, () => ({ status: 'waiting', ...WAIT() })); f.db.prepare('UPDATE tasks SET give_up_at = ?').run(Date.now() - HOUR); }],
  ['Waiting untouched for two days', 'waiting', (f) => { both(f, () => ({ status: 'waiting', ...WAIT({ check_at: new Date(Date.now() + 4 * IDLE_MS).toISOString() }) })); for (const r of [f.real, f.probe]) age(f.db, r, WAITING_FALLBACK_MS + HOUR); }],
]) {
  test(`the review sweep never starts a turn on a test task ${name}; the same real task still gets one`, async (t) => {
    const f = await pair(t);
    make(f);
    const before = getTask(f.db, f.probe);
    assert.equal(dueReason(f.db, getTask(f.db, f.real))?.code, code, 'the real task is due');
    assert.equal(dueReason(f.db, before), null, 'the test task never is');
    assert.deepEqual(findDue(f.db).map((d) => d.ref), [f.real]);
    const review = createReview({ db: f.db, tasks: f.tasks, log: quiet });
    assert.deepEqual((await review.sweep()).map((d) => d.ref), [f.real]);
    assert.equal(await f.tasks.review(f.probe), null, 'asked for directly, it is still refused');
    await tick(50);
    assert.deepEqual(runs(f.db, f.real), [code === 'never_started' ? 'start' : 'review']);
    assert.deepEqual(runs(f.db, f.probe), []);
    const after = getTask(f.db, f.probe);
    assert.deepEqual([after.status, after.needs, after.updated_at], [before.status, before.needs, before.updated_at], 'nothing on it changed');
  });
}

test('a one-off review of the open tasks leaves test tasks out', async (t) => {
  const f = await pair(t);
  both(f, { summary: 'Going' });
  assert.deepEqual(f.tasks.requestReviews().tasks.map((x) => x.ref), [f.real]);
  assert.deepEqual(findDue(f.db).map((d) => d.ref), [f.real]);
});

test('a worker ending wakes a real task, never a test task', async (t) => {
  const f = await pair(t);
  both(f, { summary: 'Going' });
  assert.equal(await f.tasks.resumeForWorkers(getTask(f.db, f.probe).id, { kind: 'worker', ended: [{ n: 1, title: 'Lane', status: 'finished' }] }), false, 'it is not counted as a wake-up');
  assert.equal(await f.tasks.resumeForWorkers(getTask(f.db, f.real).id, { kind: 'worker', ended: [{ n: 1, title: 'Lane', status: 'finished' }] }), true);
  await tick(50);
  assert.deepEqual(runs(f.db, f.probe), []);
  assert.deepEqual(runs(f.db, f.real), ['worker']);
});

test('a delay running out starts a real task, never a test task', async (t) => {
  const f = await pair(t);
  for (const ref of [f.real, f.probe]) {
    f.db.prepare('UPDATE tasks SET start_pending = 1 WHERE ref = ?').run(ref);
    await f.tasks.pause(ref, { via: 'assistant' });
    await kept(f.tasks.resumeTask(ref, { via: 'delay' }));
  }
  await until(() => runs(f.db, f.real).length === 1);
  await tick(50);
  assert.deepEqual(runs(f.db, f.real), ['start']);
  assert.deepEqual(runs(f.db, f.probe), []);
  assert.equal(getTask(f.db, f.probe).start_pending, 0, 'no start is left owed to it');
});

test('turns written down before a restart are not given to a test task', async (t) => {
  const f = await pair(t);
  const turn = JSON.stringify({ kind: 'worker', input: '[TechTeamUp] A worker ended', key: 'k1' });
  for (const ref of [f.real, f.probe]) f.db.prepare('UPDATE tasks SET turn_pending = ? WHERE ref = ?').run(turn, ref);
  f.tasks.resume();
  await until(() => runs(f.db, f.real).length === 1);
  await tick(50);
  assert.deepEqual(runs(f.db, f.probe), []);
  assert.equal(getTask(f.db, f.probe).turn_pending, null);
});

test("the check's own words still run on a test task, with the one status nudge that follows", async (t) => {
  const f = await pair(t);
  await f.tasks.message(f.probe, 'Go ahead with the check');
  await until(() => f.adapter.runs.length === 1);
  f.adapter.status[f.adapter.runs[0].id] = { status: 'completed' };
  await until(() => runs(f.db, f.probe).length === 2);
  assert.deepEqual(runs(f.db, f.probe), ['message', 'nudge']);
  f.adapter.status[f.adapter.runs[1].id] = { status: 'completed' };
  await tick(100);
  assert.deepEqual(runs(f.db, f.probe), ['message', 'nudge'], 'and nothing after it');
});

test('a tool call cannot hand a test task to an agent (a handover starts a turn with its brief)', async (t) => {
  const f = await pair(t);
  const app = createApp({ db: f.db, tasks: f.tasks, adapter: f.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const res = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer secret' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'task_update', arguments: { ref: f.probe, summary: 'Handed on', worker: 'Assistant' } } }),
  });
  const r = (await res.json()).result;
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /test task/i);
  assert.notEqual(getTask(f.db, f.probe).summary, 'Handed on', 'nothing in the update was applied');
  assert.deepEqual(runs(f.db, f.probe), []);
});
