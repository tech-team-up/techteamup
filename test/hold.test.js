// Hold check: an open-ended pause never stays held unseen. It comes back to the owner at
// its hold check (a week on at 8am UK, or review_at) as carry on / keep holding / drop it, with
// nothing run on it meanwhile. Each test here fails on the code before the hold check existed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask, listTasks, needsCounts, statusCounts } from '../src/db.js';
import { HOLD_DAYS, HOLD_KEEP, HOLD_OPTIONS, holdCheckAt, isPaused } from '../src/pause.js';
import { pauseForm } from '../src/views.js';
import { setup, tick, until, WAIT } from './helpers.js';

const DAY = 86400_000;

function withStops(ctx) {
  const h = ctx.adapter;
  h.stops = [];
  h.stopRun = async (id) => {
    h.stops.push(id);
    h.status[id] = { status: 'cancelled' };
    return { run_id: id, status: 'stopping' };
  };
  h.pauseJob = async () => {};
  h.resumeJob = async () => {};
  h.lastMessage = async () => null;
  return ctx;
}

// A Working task paused (no first run, so no stop-only run either), then its hold check is due.
async function heldWorking(ctx, { note = 'Hold off for now' } = {}) {
  const { db, tasks } = ctx;
  await tasks.create({ brand: 'SC', title: 'Build the thing', brief: 'Do it', start: false });
  tasks.update('SC-1', { status: 'working', summary: 'Half built' });
  tasks.pause('SC-1', { note });
  db.prepare("UPDATE tasks SET hold_check_at = ? WHERE ref = 'SC-1'").run(Date.now() - 1000);
  await tasks.wakeHolds();
  return getTask(db, 'SC-1');
}

test('an open-ended pause gets a hold check a week on at 8am UK; a delay gets none; review_at sets it', async (t) => {
  const { db, tasks } = withStops(setup());
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'A', brief: 'b', start: false });
  await tasks.create({ brand: 'SC', title: 'B', brief: 'b', start: false });
  await tasks.create({ brand: 'SC', title: 'C', brief: 'b', start: false });
  const before = Date.now();
  tasks.pause('SC-1');
  const a = getTask(db, 'SC-1');
  assert.equal(a.hold_check_at, holdCheckAt(before));
  assert.ok(a.hold_check_at > before + (HOLD_DAYS - 1) * DAY && a.hold_check_at < before + (HOLD_DAYS + 1) * DAY);
  assert.equal(new Date(a.hold_check_at).toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' }), '08:00');
  tasks.pause('SC-2', { until: new Date(before + 3 * 3600_000).toISOString() });
  assert.equal(getTask(db, 'SC-2').hold_check_at, null);
  const at = new Date(before + 2 * DAY).toISOString();
  tasks.pause('SC-3', { reviewAt: at });
  assert.equal(getTask(db, 'SC-3').hold_check_at, Date.parse(at));
  assert.throws(() => tasks.pause('SC-3', { reviewAt: new Date(before - DAY).toISOString() }), /review_at is in the past/);
  // The task page says when it comes back.
  assert.match(pauseForm(getTask(db, 'SC-1')), /Nothing will start until you resume it; back to you /);
});

test('a due hold check puts a held Working task to the owner without running anything', async (t) => {
  const ctx = withStops(setup());
  const { db, adapter, tasks } = ctx;
  t.after(() => tasks.stop());
  const task = await heldWorking(ctx);
  assert.equal(task.status, 'needs_you');
  assert.ok(isPaused(task), 'it stays held: nothing may run on it');
  assert.match(task.needs, /^On hold since .+\. Carry on, keep holding a week, or drop it\?$/);
  assert.deepEqual(JSON.parse(task.options), HOLD_OPTIONS);
  assert.equal(task.context, 'Why it was held: Hold off for now');
  // The question card is the control: the pause strip with its own Resume is not shown as well.
  assert.equal(pauseForm(task), '');
  // In the owner's Needs you, not hidden as held.
  assert.equal(needsCounts(db).total, 1);
  assert.equal(statusCounts(db).held, 0);
  assert.equal(listTasks(db, { status: 'needs_you', snoozed: false }).length, 1);
  // Asked once only.
  await tasks.wakeHolds();
  await tick(100);
  assert.equal(adapter.runs.length, 0);
});

test('Keep holding a week puts it back as it was, held for another week, with no run', async (t) => {
  const ctx = withStops(setup());
  const { db, adapter, tasks } = ctx;
  t.after(() => tasks.stop());
  await heldWorking(ctx);
  const at = Date.now();
  const r = await tasks.message('SC-1', HOLD_KEEP);
  assert.equal(r.held, true);
  // Asked and answered are kept in the task's decisions like any other question.
  const d = db.prepare("SELECT d.needs, d.answer FROM decisions d JOIN tasks t ON t.id = d.task_id WHERE t.ref = 'SC-1'").all();
  assert.equal(d.length, 1);
  assert.match(d[0].needs, /^On hold since /);
  assert.equal(d[0].answer, HOLD_KEEP);
  const task = getTask(db, 'SC-1');
  assert.equal(task.status, 'working');
  assert.equal(task.needs, '');
  assert.ok(isPaused(task));
  assert.equal(task.hold_asked_at, null);
  assert.equal(task.hold_check_at, holdCheckAt(at));
  assert.equal(statusCounts(db).held, 1);
  assert.equal(needsCounts(db).total, 0);
  await tick(100);
  assert.equal(adapter.runs.length, 0);
});

test('Drop it closes the task straight away with no run', async (t) => {
  const ctx = withStops(setup());
  const { db, adapter, tasks } = ctx;
  t.after(() => tasks.stop());
  await heldWorking(ctx);
  const r = await tasks.message('SC-1', 'Drop it');
  assert.equal(r.closed, true);
  const task = getTask(db, 'SC-1');
  assert.equal(task.status, 'done');
  assert.ok(!isPaused(task));
  assert.match(task.result, /^Dropped by .+ after being on hold since /);
  await tick(100);
  assert.equal(adapter.runs.length, 0);
});

test('Carry on lifts the hold and the session is told it was on hold and what was answered', async (t) => {
  const ctx = withStops(setup());
  const { db, adapter, tasks } = ctx;
  t.after(() => tasks.stop());
  await heldWorking(ctx, { note: 'Wait for my meeting with Matt' });
  await tasks.message('SC-1', 'Carry on');
  const task = getTask(db, 'SC-1');
  assert.ok(!isPaused(task));
  assert.equal(task.hold_check_at, null);
  await until(() => adapter.runs.length === 1);
  assert.match(adapter.runs[0].input, /^\[TechTeamUp\] This task was on hold since .+ \(Wait for my meeting with Matt\)\. Asked whether to carry on, keep holding or drop it, .+ answered:\n\nCarry on$/);
});

test('a held Waiting task asked and kept goes back to Waiting with its wait intact', async (t) => {
  const { db, tasks } = withStops(setup());
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Wait', brief: 'b', start: false });
  tasks.update('SC-1', { status: 'waiting', summary: 'Waiting on Bob', ...WAIT() });
  tasks.pause('SC-1');
  db.prepare("UPDATE tasks SET hold_check_at = ? WHERE ref = 'SC-1'").run(Date.now() - 1000);
  await tasks.wakeHolds();
  assert.equal(getTask(db, 'SC-1').status, 'needs_you');
  await tasks.message('SC-1', HOLD_KEEP);
  const task = getTask(db, 'SC-1');
  assert.equal(task.status, 'waiting');
  assert.equal(task.waiting_on, 'Bob at the supplier');
});

test('a held question or review comes back into the inbox as itself at its hold check', async (t) => {
  const { db, adapter, tasks } = withStops(setup());
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Pick', brief: 'b', start: false });
  tasks.update('SC-1', { status: 'review', result: 'Built', purpose: 'Testing' });
  tasks.pause('SC-1');
  assert.equal(needsCounts(db).total, 0);
  db.prepare("UPDATE tasks SET hold_check_at = ? WHERE ref = 'SC-1'").run(Date.now() - 1000);
  await tasks.wakeHolds();
  const task = getTask(db, 'SC-1');
  assert.equal(task.status, 'review');
  assert.equal(task.result, 'Built');
  assert.equal(needsCounts(db).total, 1);
  await tick(100);
  assert.equal(adapter.runs.length, 0);
});

test('resuming or re-pausing clears or keeps the hold check as it should', async (t) => {
  const ctx = withStops(setup());
  const { db, tasks } = ctx;
  t.after(() => tasks.stop());
  await heldWorking(ctx);
  // Re-paused while the question is up: the question comes off and a fresh week starts.
  tasks.pause('SC-1', { note: 'still on hold' });
  let task = getTask(db, 'SC-1');
  assert.equal(task.status, 'working');
  assert.equal(task.hold_asked_at, null);
  assert.ok(task.hold_check_at > Date.now());
  await tick(300); // the pause finishes stopping first
  await tasks.resumeTask('SC-1');
  task = getTask(db, 'SC-1');
  assert.equal(task.hold_check_at, null);
  assert.ok(!isPaused(task));
});
