import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask } from '../src/db.js';
import { findDue, IDLE_MS } from '../src/stale.js';
import { createWorkers } from '../src/workers.js';
import { setup } from './helpers.js';

// A Working task whose only remaining work is a check dated days ahead must not be reviewed every day,
// with each review's own note relayed back as a second turn: neither could find anything new, and both
// take up a work slot something else could be using.

const HOUR = 3600_000;
async function carried(t, nextRunMs, schedule = 'once at 2026-11-24 10:00') {
  const f = setup();
  t.after(() => f.tasks.stop());
  await f.tasks.create({ brand: 'SC', title: 'Lead attribution', brief: 'b', start: false });
  const id = getTask(f.db, 'SC-1').id;
  f.db.prepare("INSERT INTO task_runs(run_id,task_id,kind,status,created_at,ended_at) VALUES ('r0',?,'start','completed',?,?)").run(id, Date.now() - 2 * HOUR, Date.now() - 2 * HOUR);
  f.tasks.update('SC-1', { summary: 'Final GA4 check on Tuesday', notify: false });
  f.db.prepare("INSERT INTO task_types (name, cron_job_id, enabled, next_run_at, schedule) VALUES ('Final check', 'job1', 1, ?, ?)").run(new Date(Date.now() + nextRunMs).toISOString(), schedule);
  createWorkers({ db: f.db, adapter: {}, log: { error() {}, warn() {}, info() {}, log() {} } }).attach('SC-1', { kind: 'cron_job', id: 'job1', title: 'Final check' });
  f.db.prepare("UPDATE workers SET status = 'scheduled' WHERE task_id = ?").run(id);
  return { ...f, id };
}
const due = (db, ms) => findDue(db, { now: Date.now() + ms }).map((s) => s.ref);

test('carried by a job dated two days ahead: no review before that run, one a day after it', async (t) => {
  const { db } = await carried(t, 2 * 24 * HOUR);
  assert.deepEqual(due(db, IDLE_MS + HOUR), []); // a day on, the job has not run yet: nothing new to find
  assert.deepEqual(due(db, 2 * 24 * HOUR + HOUR), []); // just after the run: the run woke the task itself
  assert.deepEqual(due(db, 3 * 24 * HOUR + HOUR), ['SC-1']); // a day after the run: the independent check
});

test('carried by a job dated within the day: the daily clock is unchanged', async (t) => {
  const { db } = await carried(t, 2 * HOUR);
  assert.deepEqual(due(db, IDLE_MS + 2 * HOUR + 1), ['SC-1']);
});

test('a job whose date has gone by without running falls back to the daily review', async (t) => {
  const { db } = await carried(t, -HOUR);
  assert.deepEqual(due(db, IDLE_MS + 1), ['SC-1']);
});

// A recurring routine's next run is always just ahead, so the dated skip must not apply to it
// (the task would never be reviewed again). Its check comes a day after the routine has run since the
// last check, and weekly if the routine never runs.
test('carried by a recurring routine that has run since the last check: reviewed a day on', async (t) => {
  for (const schedule of ['every 120m', '28 7,14 * * 1-5', '16 9 1 * *']) {
    const { db, id } = await carried(t, 2 * 24 * HOUR, schedule);
    db.prepare("UPDATE task_types SET last_run_at = ? WHERE cron_job_id = 'job1'").run(new Date(Date.now() + 60_000).toISOString()); // ran after the task's last check
    assert.deepEqual(due(db, IDLE_MS - 3 * HOUR), [], schedule);
    assert.deepEqual(due(db, IDLE_MS + HOUR), ['SC-1'], schedule);
    db.prepare('DELETE FROM workers WHERE task_id = ?').run(id);
  }
});

test('carried by a weekly routine that has not run since: no daily review, a weekly safety check', async (t) => {
  const { db } = await carried(t, 5 * 24 * HOUR, '22 10 * * 2');
  db.prepare("UPDATE task_types SET last_run_at = ? WHERE cron_job_id = 'job1'").run(new Date(Date.now() - 3 * 24 * HOUR).toISOString());
  assert.deepEqual(due(db, IDLE_MS + HOUR), []);
  assert.deepEqual(due(db, 3 * 24 * HOUR), []);
  assert.deepEqual(due(db, 7 * 24 * HOUR + HOUR), ['SC-1']);
});

test('a cron line for set days of one month counts as dated', async (t) => {
  const { db } = await carried(t, 2 * 24 * HOUR, '45 16 23,26 11 *');
  assert.deepEqual(due(db, IDLE_MS + HOUR), []);
});

test("a note from the task's own review run is recorded, not relayed back as another turn", async (t) => {
  const { db, tasks, id } = await carried(t, 2 * 24 * HOUR);
  db.prepare("INSERT INTO task_runs(run_id,task_id,kind,status,created_at) VALUES ('rev',?,'review','running',?)").run(id, Date.now());
  const r = await tasks.note('SC-1', 'Review 10:47 UK: nothing new.', { source: 'Status review' });
  assert.equal(r.recorded, true);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM queued WHERE task_id = ?').get(id).n, 0);
  assert.ok(db.prepare('SELECT delivered_at FROM notes WHERE id = ?').get(r.note).delivered_at);
});

test('a routine note while an ordinary turn is going still reaches the task', async (t) => {
  const { db, tasks, id } = await carried(t, 2 * 24 * HOUR);
  db.prepare("INSERT INTO task_runs(run_id,task_id,kind,status,created_at) VALUES ('msg',?,'message','running',?)").run(id, Date.now());
  const r = await tasks.note('SC-1', 'GA4 check result: PASS.', { source: 'Final check job' });
  assert.notEqual(r.recorded, true);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM queued WHERE task_id = ?').get(id).n, 1);
});
