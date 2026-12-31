import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask } from '../src/db.js';
import { createReview, dueReason, lastReview, CHECK_MS, STALE_MS, UNANSWERED_MS } from '../src/stale.js';
import { createWorkers } from '../src/workers.js';
import { RESTART_CARRY_MAX } from '../src/tasks.js';
import { runInput } from '../src/timeline.js';
import { quiet, setup, until, tick, WAIT } from './helpers.js';

// A status review that a restart cut, or that failed, used to end there: the task stayed Working with
// nothing running, a worker that ended during it woke nobody, and the review counted as done for four hours.
const HOUR = 3600_000;
const MIN = 60_000;
const CUT = { status: 'interrupted', error: 'Gateway shutdown interrupted the run.' };
const row = (db, id) => db.prepare('SELECT * FROM task_runs WHERE run_id = ?').get(id);
const kinds = (db) => db.prepare('SELECT kind FROM task_runs ORDER BY created_at, rowid').all().map((r) => r.kind);
const due = (db, ms = 0) => dueReason(db, getTask(db, 'SC-1'), { now: Date.now() + ms })?.code ?? null;

// A task whose one finished turn was five hours ago, so its review is due.
async function fixture(t, update = { summary: 'Building' }) {
  const f = setup();
  t.after(() => f.tasks.stop());
  await f.tasks.create({ brand: 'SC', title: 'Task', brief: 'b', start: false });
  const id = getTask(f.db, 'SC-1').id;
  const at = Date.now() - 5 * HOUR;
  f.db.prepare("INSERT INTO task_runs(run_id,task_id,kind,status,created_at,ended_at) VALUES ('r0',?,'start','completed',?,?)").run(id, at, at + MIN);
  f.tasks.update('SC-1', update);
  f.db.prepare('UPDATE tasks SET created_at = ? WHERE id = ?').run(at, id);
  f.workers = createWorkers({ db: f.db, adapter: {}, log: quiet });
  f.id = id;
  f.review = async () => {
    await createReview({ db: f.db, tasks: f.tasks, log: quiet }).sweep();
    return f.adapter.runs.at(-1);
  };
  f.end = async (run, how) => {
    f.adapter.status[run.id] = how;
    await until(() => row(f.db, run.id).status !== 'running');
    await tick();
    await tick();
  };
  return f;
}
const endWorker = (db, taskId, n, at = Date.now()) => db.prepare("UPDATE workers SET status = 'finished', ended_at = ? WHERE task_id = ? AND n = ?").run(at, taskId, n);

test('a review cut by a restart, its worker ending meanwhile: the task gets a turn that says both', async (t) => {
  const f = await fixture(t);
  f.workers.attach('SC-1', { kind: 'process', id: '4242', title: 'Full test run' });
  const review = await f.review();
  assert.equal(row(f.db, review.id).kind, 'review');
  endWorker(f.db, f.id, 1);
  await f.end(review, CUT);
  await until(() => f.adapter.runs.length === 2);
  assert.deepEqual(kinds(f.db), ['start', 'review', 'continue']);
  const { input } = f.adapter.runs[1];
  assert.match(input, /status review of SC-1 was cut off before it finished \(the agent restarted\)/);
  assert.match(input, /check what was done before doing anything again/);
  assert.match(input, /SC-1\/1 "Full test run" finished/);
  assert.equal(getTask(f.db, 'SC-1').status, 'working');
  assert.equal(f.sent.length, 0);
  // The page says why in one plain line.
  assert.match(runInput('continue', row(f.db, 'run_2').input).note, /^The status review was cut off, so asked .+ to carry on$/);
  // The carry-on finishing its work is the check the review began: no second one a quarter of an hour later.
  f.workers.attach('SC-1', { kind: 'process', id: '4243', title: 'Next' });
  await f.end(f.adapter.runs[1], { status: 'completed' });
  await until(() => f.adapter.runs.length === 3); // work going with no word on how long: asked once
  await f.end(f.adapter.runs[2], { status: 'completed' });
  assert.equal(due(f.db, HOUR), null);
  assert.equal(due(f.db, STALE_MS + MIN), 'working_review');
});

test('a review cut or failed with no worker at all gives the Working task a turn', async (t) => {
  for (const how of [CUT, { status: 'failed', error: 'boom' }]) {
    const f = await fixture(t);
    await f.end(await f.review(), how);
    await until(() => f.adapter.runs.length === 2);
    assert.equal(row(f.db, 'run_2').kind, 'continue');
    assert.equal(f.sent.length, 0);
    f.tasks.stop();
  }
});

test('a cut review with a worker still going: that worker\'s ending wakes the task, and the review is due again', async (t) => {
  const f = await fixture(t);
  f.workers.attach('SC-1', { kind: 'process', id: '4242', title: 'Full test run' });
  await f.end(await f.review(), CUT);
  assert.equal(f.adapter.runs.length, 1);
  assert.equal(due(f.db), null);
  assert.equal(due(f.db, CHECK_MS + MIN), 'working_review');
  endWorker(f.db, f.id, 1, Date.now() + 5);
  assert.equal((await f.workers.pending(getTask(f.db, 'SC-1'))).kind, 'worker');
});

test('a review stopped on purpose, or a task paused meanwhile, starts nothing and counts as before', async (t) => {
  const f = await fixture(t);
  await f.end(await f.review(), { status: 'cancelled' });
  assert.equal(f.adapter.runs.length, 1);
  assert.equal(due(f.db, HOUR), null);
  assert.equal(due(f.db, STALE_MS + MIN), 'working_review');
  f.tasks.stop();

  const p = await fixture(t);
  const review = await p.review();
  p.db.prepare('UPDATE tasks SET paused_at = ? WHERE id = ?').run(Date.now(), p.id);
  await p.end(review, CUT);
  assert.equal(p.adapter.runs.length, 1);
  assert.equal(due(p.db, 9 * HOUR), null);
});

test('a cut review of a Waiting, Needs you or requested task is due again, silently, and says it was cut', async (t) => {
  const past = (h) => new Date(Date.now() - h * HOUR).toISOString();
  const w = await fixture(t, { status: 'waiting', ...WAIT(), summary: 'Supplier reply' });
  w.tasks.update('SC-1', { check_at: past(1) });
  await w.end(await w.review(), CUT);
  assert.equal(w.adapter.runs.length, 1); // still background: the sweep takes it, no turn of its own
  assert.equal(w.sent.length, 0);
  assert.equal(getTask(w.db, 'SC-1').status, 'waiting');
  assert.equal(lastReview(w.db, w.id), null);
  assert.equal(due(w.db), null);
  assert.equal(due(w.db, CHECK_MS + MIN), 'check_at');
  w.db.prepare('UPDATE task_runs SET ended_at = ended_at - ? WHERE run_id = ?').run(CHECK_MS + MIN, 'run_1');
  const again = await w.review();
  assert.equal(again.id, 'run_2');
  assert.match(again.input, /last review of this task was cut off before it finished \(the agent restarted\).*Check what it had already done/);
  await w.end(again, { status: 'completed' });
  assert.equal(due(w.db, HOUR), null);
  assert.equal(w.sent.length, 0);
  w.tasks.stop();

  const n = await fixture(t, { status: 'needs_you', needs: 'Approve?', options: ['Yes', 'No'], summary: 'Yours' });
  n.db.prepare('UPDATE tasks SET needs_at = ?').run(Date.now() - UNANSWERED_MS - 1);
  const alerts = n.sent.length;
  await n.end(await n.review(), CUT);
  assert.equal(n.adapter.runs.length, 1);
  assert.equal(n.sent.length, alerts);
  assert.equal(due(n.db, CHECK_MS + MIN), 'unanswered');
});

test('a review that keeps failing is tried less and less often, and never becomes a question', async (t) => {
  const f = await fixture(t, { status: 'waiting', ...WAIT(), summary: 'Supplier reply' });
  f.tasks.update('SC-1', { check_at: new Date(Date.now() - HOUR).toISOString() });
  const at = Date.now();
  const waits = [];
  for (let i = 1; i <= 7; i++) {
    f.db.prepare("INSERT INTO task_runs(run_id,task_id,kind,status,error,created_at,ended_at) VALUES (?,?,'review','failed','boom',?,?)").run(`f${i}`, f.id, at - 8 + i, at - 8 + i);
    let m = 0;
    while (!due(f.db, m * MIN) && m < 1000) m++;
    waits.push(m);
  }
  assert.deepEqual(waits, [15, 30, 60, 120, 240, 240, 240]);
  assert.equal(f.sent.length, 0);
  // The outside party's give-up date never waits on our own reviews failing.
  f.db.prepare('UPDATE tasks SET give_up_at = ? WHERE id = ?').run(Date.now() - 1, f.id);
  assert.equal(due(f.db), 'give_up');
});

test('a rate-limited review, or one the agent\'s own fault broke, is left to the next review', async (t) => {
  const f = await fixture(t);
  await f.end(await f.review(), { status: 'failed', error: 'HTTP 429: rate_limit_error' });
  assert.equal(f.adapter.runs.length, 1);
  assert.equal(due(f.db, CHECK_MS + MIN), 'working_review');
  assert.equal(f.sent.length, 0);
  f.tasks.stop();

  const b = await fixture(t);
  await b.end(await b.review(), { status: 'failed', error: 'broken', agentFault: true });
  assert.equal(b.adapter.runs.length, 1);
  assert.equal(due(b.db, CHECK_MS + MIN), 'working_review');
  assert.equal(b.sent.length, 0);
});

test('restart after restart: the ending is told each time, and the limit on carry-ons in a row still holds', async (t) => {
  const f = await fixture(t);
  f.workers.attach('SC-1', { kind: 'process', id: '4242', title: 'Full test run' });
  const review = await f.review();
  endWorker(f.db, f.id, 1);
  await f.end(review, CUT);
  for (let i = 2; i <= RESTART_CARRY_MAX + 2; i++) {
    await until(() => f.adapter.runs.length === i);
    assert.match(f.adapter.runs[i - 1].input, /SC-1\/1 "Full test run" finished/);
    await f.end(f.adapter.runs[i - 1], CUT);
  }
  await until(() => getTask(f.db, 'SC-1').status === 'needs_you');
  assert.equal(f.adapter.runs.length, RESTART_CARRY_MAX + 2);
  assert.equal(f.sent.length, 1);
});

test('a cut review of a task a booked job carries: another turn only for work that ended during it', async (t) => {
  const booked = async () => {
    const f = await fixture(t);
    f.db.prepare("INSERT INTO task_types (name, cron_job_id, enabled, next_run_at, schedule) VALUES ('Later', 'job1', 1, ?, '0 9 * * *')").run(new Date(Date.now() + 5 * HOUR).toISOString());
    f.workers.attach('SC-1', { kind: 'cron_job', id: 'job1', title: 'Later' });
    f.db.prepare("UPDATE workers SET status = 'scheduled' WHERE kind = 'cron_job'").run();
    f.db.prepare('UPDATE tasks SET review_requested_at = ? WHERE id = ?').run(Date.now(), f.id);
    return f;
  };
  const f = await booked();
  await f.end(await f.review(), CUT);
  assert.equal(f.adapter.runs.length, 1);
  assert.equal(due(f.db, CHECK_MS + MIN), 'requested');
  f.tasks.stop();

  const g = await booked();
  g.workers.attach('SC-1', { kind: 'process', id: '4242', title: 'Full test run' });
  const review = await g.review();
  endWorker(g.db, g.id, 2);
  await g.end(review, CUT);
  await until(() => g.adapter.runs.length === 2);
  assert.match(g.adapter.runs[1].input, /SC-1\/2 "Full test run" finished/);
});
