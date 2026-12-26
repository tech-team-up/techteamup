import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask } from '../src/db.js';
import { setup, until, tick } from './helpers.js';

for (const state of ['future', 'disabled', 'overdue', 'missing-time', 'removed']) {
  test(`end-of-turn reminder respects ${state} scheduled continuation`, async (t) => {
    const { db, adapter, tasks } = setup();
    t.after(() => tasks.stop());
    await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Scheduled review', brief: 'b' });
    const task = getTask(db, 'SYS-1');
    const next = state === 'missing-time' ? null : new Date(Date.now() + (state === 'overdue' ? -10 * 60_000 : 60_000)).toISOString();
    db.prepare('INSERT INTO task_types (name, cron_job_id, enabled, next_run_at, last_status) VALUES (?, ?, ?, ?, ?)')
      .run('Review', 'review-job', state === 'disabled' ? 0 : 1, next, state === 'removed' ? 'removed' : 'ok');
    db.prepare('INSERT INTO workers (task_id, n, kind, source_id, title, brief, status, started_at, created_at) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)')
      .run(task.id, 'cron_job', 'review-job', 'Review', 'b', 'scheduled', Date.now(), Date.now());
    adapter.status.run_1 = { status: 'completed' };
    await until(() => db.prepare("SELECT status FROM task_runs WHERE run_id = 'run_1'").get().status === 'completed');
    if (state === 'future') {
      await tick(80);
      assert.equal(adapter.runs.length, 1, 'a real future continuation must not generate a false idle nudge');
      assert.equal(getTask(db, 'SYS-1').status, 'working');
    } else {
      await until(() => adapter.runs.length === 2);
      assert.match(adapter.runs[1].input, /still marked Working/);
    }
  });
}

test('a scheduled continuation still permits the whole task to enter review', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Delivered', brief: 'b', start: false });
  const task = getTask(db, 'SYS-1');
  db.prepare('INSERT INTO task_types (name, cron_job_id, enabled, next_run_at) VALUES (?, ?, 1, ?)')
    .run('Routine', 'future-job', new Date(Date.now() + 60_000).toISOString());
  db.prepare('INSERT INTO workers (task_id, n, kind, source_id, title, brief, status, started_at, created_at) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)')
    .run(task.id, 'cron_job', 'future-job', 'Routine', 'b', 'scheduled', Date.now(), Date.now());
  tasks.update('SYS-1', { status: 'review', result: 'Whole request delivered', purpose: 'Delivered', next_step: 'nothing' });
  assert.equal(getTask(db, 'SYS-1').status, 'review');
});
