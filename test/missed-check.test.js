import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask } from '../src/db.js';
import { createWorkers, workerLine } from '../src/workers.js';
import { workerCard } from '../src/views.js';
import { quiet, setup, tick, until } from './helpers.js';

// A task was delayed while its one-shot scheduled check was due;
// when the delay ended Hermes refused to turn the check back on ("one-shot time ... is in the past
// ... will never fire"), the app logged it as an error and told the carry-on turn "Its scheduled
// checks are back on", which was false. A one-shot whose time passed while the task was paused is
// an expected state: the check is shown as missed and the turn is told which one and when it was due.

const DUE = '2026-10-31T16:00:00+00:00';
const refusal = (id) =>
  Object.assign(new Error(`Hermes POST /api/jobs/${id}/resume -> 500: {"error": "Cannot resume: one-shot time ${DUE} is in the past (grace window: 120s) and will never fire."}`), { status: 500 });

function withJobs(ctx, resume) {
  const h = ctx.adapter;
  h.jobCalls = [];
  h.stopRun = async (id) => {
    h.status[id] = { status: 'cancelled' };
    return { run_id: id, status: 'stopping' };
  };
  h.pauseJob = async (id) => h.jobCalls.push(['pause', id]);
  h.resumeJob = async (id) => {
    h.jobCalls.push(['resume', id]);
    return resume(id);
  };
  h.lastMessage = async () => null;
  return ctx;
}

function capture(t) {
  const errors = [];
  const was = quiet.error;
  quiet.error = (m) => errors.push(String(m));
  t.after(() => (quiet.error = was));
  return errors;
}

// A working task with two attached checks: a one-shot (job_once) and a recurring one (job_daily).
async function pausedWithChecks(ctx, { until: delay = true } = {}) {
  const { db, adapter, tasks } = ctx;
  await tasks.create({ brand: 'SC', title: 'Claim the listings', brief: 'Do it' });
  const task = getTask(db, 'SC-1');
  db.prepare("INSERT INTO task_types (name, cron_job_id, enabled, next_run_at) VALUES ('Yelp claim check', 'job_once', 1, ?), ('Daily listing check', 'job_daily', 1, NULL)").run(DUE);
  const add = db.prepare("INSERT INTO workers (task_id, n, kind, source_id, title, brief, status, started_at, created_at) VALUES (?, ?, 'cron_job', ?, ?, '', 'scheduled', ?, ?)");
  add.run(task.id, 1, 'job_once', 'Check the Yelp claims went through', Date.now(), Date.now());
  add.run(task.id, 2, 'job_daily', 'Daily listing check', Date.now(), Date.now());
  const at = Date.now() + 3600_000;
  tasks.pause('SC-1', delay ? { until: new Date(at).toISOString() } : {});
  await until(() => adapter.jobCalls.filter((c) => c[0] === 'pause').length === 2);
  await until(() => adapter.runs.length === 2);
  adapter.status.run_2 = { status: 'completed' };
  await until(() => !tasks.activeRun(task.id));
  await tick(50);
  return { task, at };
}

test('a one-shot check whose time passed while paused is a missed check: no error, the turn is told which and when, the worker shows it did not run', async (t) => {
  const errors = capture(t);
  const ctx = withJobs(setup(), async (id) => {
    if (id === 'job_once') throw refusal(id);
    return { ok: true };
  });
  const { db, adapter, tasks } = ctx;
  t.after(() => tasks.stop());
  const { task, at } = await pausedWithChecks(ctx);
  assert.equal(await tasks.wakePaused(at + 1000), 1);
  await until(() => adapter.runs.length === 3);
  const input = adapter.runs[2].input;
  assert.match(input, /^\[TechTeamUp\] Resumed: The delay the owner set has ended/);
  assert.match(input, /Your scheduled check "Check the Yelp claims went through" \(job job_once\) was due Sat 31 Oct 16:00 UK while paused and did not run: run it now or reschedule it\./);
  assert.match(input, /Scheduled check back on: "Daily listing check"\./);
  assert.doesNotMatch(input, /Its scheduled checks are back on/);
  // Not an error: it is an expected state.
  assert.deepEqual(errors.filter((e) => /resume check/.test(e)), []);
  // The recurring check is on again; the one-shot stays off and its worker says it was missed.
  assert.equal(db.prepare("SELECT enabled FROM task_types WHERE cron_job_id = 'job_daily'").get().enabled, 1);
  assert.equal(db.prepare("SELECT enabled FROM task_types WHERE cron_job_id = 'job_once'").get().enabled, 0);
  const w = db.prepare('SELECT * FROM workers WHERE task_id = ? AND n = 1').get(task.id);
  assert.equal(w.status, 'finished');
  assert.match(w.note, /^Missed: was due Sat 31 Oct 16:00 UK while the task was paused, so it did not run/);
  assert.ok(w.ended_at < getTask(db, 'SC-1').resumed_at, 'ended before the resume, so it never wakes the task a second time');
  assert.match(workerLine('SC-1', w), /: Missed: was due Sat 31 Oct 16:00 UK/);
  const card = workerCard('SC-1', w);
  assert.match(card, />Missed</);
  assert.match(card, /Missed: was due Sat 31 Oct 16:00 UK while the task was paused/);
  // The worker pass keeps it as missed and nothing wakes the task again for that "ended" check.
  tasks.update('SC-1', { status: 'review', result: 'r', purpose: 'p' });
  adapter.status.run_3 = { status: 'completed' };
  await until(() => !tasks.activeRun(task.id));
  await tick(100);
  assert.equal(adapter.runs.length, 3);
  const workers = createWorkers({ db, adapter, log: quiet });
  await workers.refresh(task.id);
  assert.match(db.prepare('SELECT note FROM workers WHERE task_id = ? AND n = 1').get(task.id).note, /^Missed:/);
  assert.equal(await workers.pending(getTask(db, 'SC-1')), null);
  // Rescheduled by the assistant (the cron sync sees it enabled again): watching again, the missed note gone.
  db.prepare("UPDATE task_types SET enabled = 1, next_run_at = ? WHERE cron_job_id = 'job_once'").run(new Date(Date.now() + 3600_000).toISOString());
  await workers.refresh(task.id);
  const again = db.prepare('SELECT status, note FROM workers WHERE task_id = ? AND n = 1').get(task.id);
  assert.equal(again.status, 'scheduled');
  assert.equal(again.note, null);
});

test('a genuine failure turning a check back on is still logged, and the turn is told it is not back on', async (t) => {
  const errors = capture(t);
  const ctx = withJobs(setup(), async (id) => {
    if (id === 'job_daily') throw Object.assign(new Error(`Hermes POST /api/jobs/${id}/resume -> 404: {"error": "Job not found"}`), { status: 404 });
    return { ok: true };
  });
  const { db, adapter, tasks } = ctx;
  t.after(() => tasks.stop());
  await pausedWithChecks(ctx, { until: false });
  await tasks.resumeTask('SC-1');
  await until(() => adapter.runs.length === 3);
  const input = adapter.runs[2].input;
  assert.match(input, /Your scheduled check "Daily listing check" \(job job_daily\) could not be turned back on \(Hermes POST \/api\/jobs\/job_daily\/resume -> 404/);
  assert.match(input, /Scheduled check back on: "Check the Yelp claims went through"\./);
  assert.doesNotMatch(input, /Its scheduled checks are back on/);
  assert.equal(errors.filter((e) => /^resume check job_daily: /.test(e)).length, 1);
  assert.equal(db.prepare("SELECT enabled FROM task_types WHERE cron_job_id = 'job_daily'").get().enabled, 0);
});

test('every check back on still reads as before', async (t) => {
  const ctx = withJobs(setup(), async () => ({ ok: true }));
  const { adapter, tasks } = ctx;
  t.after(() => tasks.stop());
  await pausedWithChecks(ctx, { until: false });
  await tasks.resumeTask('SC-1');
  await until(() => adapter.runs.length === 3);
  assert.match(adapter.runs[2].input, /Its scheduled checks are back on\./);
  assert.doesNotMatch(adapter.runs[2].input, /did not run|could not be turned back on/);
});

test("a message that lifts the pause carries the missed check with the owner's words", async (t) => {
  const errors = capture(t);
  const ctx = withJobs(setup(), async (id) => {
    if (id === 'job_once') throw refusal(id);
    return { ok: true };
  });
  const { adapter, tasks } = ctx;
  t.after(() => tasks.stop());
  await pausedWithChecks(ctx, { until: false });
  await tasks.message('SC-1', 'Carry on now please');
  await until(() => adapter.runs.length === 3);
  assert.match(adapter.runs[2].input, /^Carry on now please\n\n\[TechTeamUp\] Your scheduled check "Check the Yelp claims went through" \(job job_once\) was due Sat 31 Oct 16:00 UK while paused and did not run: run it now or reschedule it\.$/);
  assert.deepEqual(errors.filter((e) => /resume check/.test(e)), []);
});
