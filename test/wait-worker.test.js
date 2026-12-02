import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask } from '../src/db.js';
import { createWorkers } from '../src/workers.js';
import { quiet, setup, WAIT } from './helpers.js';

// A task was Waiting; the assistant attached a process worker and in
// the same second sent a summary-only task_update. It was refused "Can't set SC-1 to Waiting: its
// worker ... is still running", telling it to send the update again without status "waiting", which
// it had not sent. A task with its own worker running is Working (OWN_WORKER_RULE): attaching one to a
// Waiting task moves it to Working and keeps the wait, and an update naming no status is never refused
// for a status it didn't ask for.

async function fixture(t) {
  const f = setup();
  t.after(() => f.tasks.stop());
  await f.tasks.create({ brand: 'SC', title: 'Harbour Coffee photos', brief: 'Copy the photos', start: false });
  f.tasks.update('SC-1', { status: 'waiting', summary: 'Waiting on the supplier', ...WAIT({ waiting_on: 'Harbour Coffee (supplier terms)', done_except: 'Supplier terms to land' }) });
  return f;
}

test('attaching a worker to a Waiting task moves it to Working, and a summary-only update then goes through', async (t) => {
  const { db, tasks } = await fixture(t);
  const before = getTask(db, 'SC-1');
  assert.equal(before.status, 'waiting');
  const r = createWorkers({ db, adapter: {}, log: quiet }).attach('SC-1', { kind: 'process', id: '4242', title: 'Copying photos to Drive' });
  assert.equal(getTask(db, 'SC-1').status, 'working', 'a task with its own worker running is Working');
  assert.match(r.note, /Working now/);
  assert.match(r.note, /status "waiting"\) puts it back/);
  const out = tasks.update('SC-1', { summary: 'Copying the photos now', notify: false });
  assert.equal(out.status, 'working');
  assert.equal(getTask(db, 'SC-1').summary, 'Copying the photos now');
  assert.equal(out.wait_kept.on, 'Harbour Coffee (supplier terms)');

  // The worker ends: status "waiting" alone puts back the same wait (party, start, give-up, Done except).
  db.prepare("UPDATE workers SET status = 'finished'").run();
  const back = tasks.update('SC-1', { status: 'waiting', summary: 'Photos copied; waiting on terms' });
  assert.equal(back.status, 'waiting');
  const after = getTask(db, 'SC-1');
  assert.equal(after.waiting_on, before.waiting_on);
  assert.equal(after.waiting_since, before.waiting_since);
  assert.equal(after.give_up_at, before.give_up_at);
  assert.equal(after.done_except, 'Supplier terms to land');
  assert.equal(after.check_at, before.check_at);
  assert.equal(after.held_wait, null, 'the kept wait is used up');
});

test('a summary-only update is never refused for a Waiting it did not ask for', async (t) => {
  const { db, tasks } = await fixture(t);
  // A worker already running on a Waiting task (attached before this fix, or set running directly).
  const id = getTask(db, 'SC-1').id;
  db.prepare("INSERT INTO workers (task_id, n, kind, source_id, title, brief, status, started_at, created_at) VALUES (?, 1, 'process', '4343', 'Copying photos', '', 'running', ?, ?)").run(id, Date.now(), Date.now());
  const out = tasks.update('SC-1', { summary: 'Still copying', notify: false });
  assert.equal(out.status, 'working');
  assert.match(out.moved_to_working, /SC-1\/1/);
  assert.equal(getTask(db, 'SC-1').summary, 'Still copying');
  // Asking for Waiting while that worker still runs is still refused, and its advice now works.
  assert.throws(() => tasks.update('SC-1', { status: 'waiting', summary: 'x' }), /send this update again without status "waiting"/);
  assert.equal(tasks.update('SC-1', { summary: 'Sent again without status' }).status, 'working');
});

test('a scheduled check attached to a Waiting task leaves it Waiting', async (t) => {
  const { db } = await fixture(t);
  createWorkers({ db, adapter: {}, log: quiet }).attach('SC-1', { kind: 'cron_job', id: 'abc123def456', title: 'Daily check' });
  assert.equal(getTask(db, 'SC-1').status, 'waiting');
});

test('a kept wait ends when the task goes for review instead', async (t) => {
  const { db, tasks } = await fixture(t);
  createWorkers({ db, adapter: {}, log: quiet }).attach('SC-1', { kind: 'process', id: '4444', title: 'Copy' });
  db.prepare("UPDATE workers SET status = 'finished'").run();
  tasks.update('SC-1', { status: 'review', summary: 'Done', result: 'r', purpose: 'p', next_step: 'nothing' });
  assert.equal(getTask(db, 'SC-1').held_wait, null);
});
