import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask, openDb } from '../src/db.js';
import { findDue, createReview } from '../src/stale.js';
import { createWorkers } from '../src/workers.js';
import { createSlots, writeLimit } from '../src/slots.js';
import { taskRow, taskTop, doneExceptLine } from '../src/views.js';
import { createTaskService } from '../src/tasks.js';
import { importSeed } from '../src/db.js';
import { fakeAgent, seed, settling, quiet, setup, until, tick, WAIT } from './helpers.js';

// Nothing silently dies in Waiting. Waiting means an outside party and the
// app holds it to that: who it waits on, the next check and a give-up date taken from the real
// situation. When the give-up date passes the task comes to the owner with a recommended next step. A task
// whose main job is delivered reads "Done except: ...". The owner's own message on a Waiting task goes
// straight through, and a reply that leaves it Working with nothing running puts it back.

const H = 3600_000;
const iso = (ms) => new Date(Date.now() + ms).toISOString();
const view = (db, tasks, ref) => tasks.publicTask(getTask(db, ref));

async function fixture(t) {
  const f = setup();
  t.after(() => f.tasks.stop());
  await f.tasks.create({ brand: 'SC', title: 'Gravity Forms patch', brief: 'Patch the estate', start: false });
  return f;
}

test('Waiting is refused without who it waits on, the next check and a give-up date', async (t) => {
  const { db, tasks } = await fixture(t);
  const up = (o) => () => tasks.update('SC-1', { status: 'waiting', summary: 's', ...o });
  assert.throws(up({ check_at: iso(H), give_up_at: iso(48 * H) }), /waiting_on is missing/);
  assert.throws(up({ waiting_on: 'Jordan at Acme Supplies', give_up_at: iso(48 * H) }), /check_at is missing/);
  assert.throws(up({ waiting_on: 'Jordan at Acme Supplies', check_at: iso(H) }), /give_up_at is missing/);
  assert.throws(up({ waiting_on: 'Jordan at Acme Supplies', check_at: iso(H), give_up_at: iso(-H) }), /give_up_at must be in the future/);
  assert.throws(up({ waiting_on: 'Jordan at Acme Supplies', check_at: iso(H), give_up_at: 'Monday' }), /ISO timestamp with timezone/);
  assert.equal(getTask(db, 'SC-1').status, 'working', 'nothing landed');
});

test('Waiting on our own work is refused: a routine, a test, a usage limit, or a worker still running', async (t) => {
  const { db, tasks } = await fixture(t);
  for (const on of ['our daily send routine', 'the paper test to 24 Nov', "Claude main's weekly limit reset", 'our own scheduled check', 'the next run']) {
    assert.throws(() => tasks.update('SC-1', { status: 'waiting', ...WAIT({ waiting_on: on }) }), /is our own work, not an outside party/, on);
  }
  createWorkers({ db, adapter: {}, log: quiet }).attach('SC-1', { kind: 'process', id: '4242', title: 'Paper test' });
  db.prepare("UPDATE workers SET status = 'running'").run();
  assert.throws(() => tasks.update('SC-1', { status: 'waiting', ...WAIT() }), /worker SC-1\/1 \("Paper test"\) is still running, so the task is Working/);
  // A scheduled check between runs is not a running worker.
  db.prepare("UPDATE workers SET kind = 'cron_job', status = 'scheduled'").run();
  tasks.update('SC-1', { status: 'waiting', ...WAIT({ waiting_on: 'Meta App Review' }) });
  assert.equal(getTask(db, 'SC-1').status, 'waiting');
});

test('a proper wait reads back on task_get; a check moves check_at but the give-up date only moves later with a reason, logged', async (t) => {
  const { db, tasks } = await fixture(t);
  const since = new Date(Date.now() - 24 * H).toISOString();
  const giveUp = iso(5 * 24 * H);
  tasks.update('SC-1', { status: 'waiting', summary: 'Waiting on Acme Supplies', waiting_on: 'Jordan at Acme Supplies', waiting_since: since, check_at: iso(H), give_up_at: giveUp, owner_action: 'nothing', our_action: 'nothing' });
  const g = view(db, tasks, 'SC-1');
  assert.equal(g.waiting.on, 'Jordan at Acme Supplies');
  assert.equal(Date.parse(g.waiting.since), Date.parse(since));
  assert.equal(Date.parse(g.waiting.give_up_at), Date.parse(giveUp));
  assert.match(g.waiting.log[0].what, /^Give-up date set to /);
  // The daily check found nothing new: it moves the next check only.
  tasks.update('SC-1', { summary: 'Checked: still nothing from Jordan', check_at: iso(24 * H), notify: false });
  assert.equal(getTask(db, 'SC-1').give_up_at, Date.parse(giveUp));
  assert.equal(getTask(db, 'SC-1').waiting_since, Date.parse(since), 'the wait keeps its real start');
  assert.throws(() => tasks.update('SC-1', { give_up_at: iso(9 * 24 * H) }), /without give_up_reason/);
  tasks.update('SC-1', { give_up_at: iso(9 * 24 * H), give_up_reason: 'Jordan: "new build by Friday"' });
  const log = view(db, tasks, 'SC-1').waiting.log;
  assert.match(log[0].what, /^Give-up date moved from .* to /);
  assert.equal(log[0].reason, 'Jordan: "new build by Friday"');
  // Earlier is always fine.
  tasks.update('SC-1', { give_up_at: iso(2 * 24 * H) });
  // Leaving Waiting ends the give-up date and the Done except line.
  tasks.update('SC-1', { status: 'working', summary: 'Patching now' });
  assert.equal(getTask(db, 'SC-1').give_up_at, null);
  assert.equal(view(db, tasks, 'SC-1').waiting, undefined);
});

test('give-up date passed: due before the next check, the review is told to put it to the owner, and if it does not the app does', async (t) => {
  const { db, adapter, tasks } = await fixture(t);
  tasks.update('SC-1', { status: 'waiting', summary: 'Waiting on Your Event Scotland', ...WAIT({ waiting_on: 'Your Event Scotland', check_at: iso(H), give_up_at: iso(2 * H) }) });
  db.prepare('UPDATE tasks SET give_up_at = ?, check_at = ? WHERE ref = ?').run(Date.now() - 60_000, Date.now() - 120_000, 'SC-1');
  const d = findDue(db)[0];
  assert.equal(d.code, 'give_up');
  assert.match(d.why, /give-up date .* passed while it was still waiting on Your Event Scotland/);
  // A Waiting task can't be kept Waiting past its give-up date without a new date and reason.
  assert.throws(() => tasks.update('SC-1', { summary: 'still nothing', notify: false }), /give-up date .* has passed/);
  const runs = adapter.runs.length;
  assert.ok(await tasks.review('SC-1'));
  await until(() => adapter.runs.length === runs + 1);
  const run = adapter.runs.at(-1);
  assert.match(run.input, /The wait's give-up date has passed/);
  assert.match(run.input, /"Chase another way", "Drop it", "Wait until a new date"/);
  // The review ends with the task still Waiting: the app puts it to the owner itself.
  adapter.status[run.id] = { status: 'completed' };
  await until(() => getTask(db, 'SC-1').status === 'needs_you');
  const card = view(db, tasks, 'SC-1');
  assert.match(card.needs, /^The wait on Your Event Scotland passed its give-up date/);
  assert.deepEqual(card.options, ['Chase another way', 'Drop it', 'Wait until a new date']);
  assert.match(card.context, /Waiting on: Your Event Scotland since /);
  assert.deepEqual(findDue(db).map((x) => x.code), []);
});

test('a give-up review that fails still brings the task to the owner', async (t) => {
  const { db, adapter, tasks } = await fixture(t);
  tasks.update('SC-1', { status: 'waiting', ...WAIT({ waiting_on: 'Jordan at Acme Supplies' }) });
  db.prepare('UPDATE tasks SET give_up_at = ? WHERE ref = ?').run(Date.now() - 60_000, 'SC-1');
  await tasks.review('SC-1');
  await until(() => adapter.runs.length >= 1);
  adapter.status[adapter.runs.at(-1).id] = { status: 'failed', error: 'model error' };
  await until(() => getTask(db, 'SC-1').status === 'needs_you');
  assert.match(getTask(db, 'SC-1').needs, /Jordan at Acme Supplies/);
});

test('Done except: the list row and the task page lead with the step left, who it waits on and since when', async (t) => {
  const { db, tasks } = await fixture(t);
  tasks.update('SC-1', { status: 'waiting', summary: 'Site live and indexable; one outside step left.', ...WAIT({ waiting_on: 'Acme Media', waiting_since: '2026-10-29T19:28:00+00:00', done_except: 'Acme Media to pay out the $500' }) });
  const task = getTask(db, 'SC-1');
  assert.equal(doneExceptLine(task), 'Done except: Acme Media to pay out the $500 (waiting on Acme Media since 29 Oct)');
  assert.match(taskRow(task), /<span class="row-line">Done except: Acme Media to pay out the \$500 \(waiting on Acme Media since 29 Oct\)<\/span>/);
  const top = taskTop(task, { running: false, options: [] });
  assert.match(top, /<span class="know-line">Done except: Acme Media/);
  assert.match(top, /Site live and indexable/, 'the summary is still there in full');
  // Without done_except the row is the summary as before; leaving Waiting clears it.
  tasks.update('SC-1', { done_except: '' });
  assert.match(taskRow(getTask(db, 'SC-1')), /<span class="row-line">Site live and indexable/);
  tasks.update('SC-1', { done_except: 'Acme Media to pay out the $500' });
  tasks.update('SC-1', { status: 'review', summary: 'Paid out', result: 'r', purpose: 'p', next_step: 'nothing' });
  assert.equal(getTask(db, 'SC-1').done_except, '');
});

// Replay: the owner asked "Is this done?" on an alerts task (Waiting on
// Jordan at Acme Supplies). The message flipped it to Working; the reply ("No, it isn't done") updated only
// the summary and ended, leaving it Working with nothing running.
test('replay: a reply that leaves a Waiting task Working with nothing running puts it back to Waiting, logged, no nudge', async (t) => {
  const { db, adapter, tasks } = await fixture(t);
  const check = iso(3 * 24 * H);
  const giveUp = iso(6 * 24 * H);
  tasks.update('SC-1', { status: 'waiting', summary: 'Waiting on Jordan at Acme Supplies for the real 3.1.3 file', waiting_on: 'Jordan at Acme Supplies', check_at: check, give_up_at: giveUp, owner_action: 'nothing', our_action: 'nothing' });
  await tasks.message('SC-1', 'Is this done?');
  await until(() => adapter.runs.some((r) => r.input === 'Is this done?'));
  const run = adapter.runs.find((r) => r.input === 'Is this done?');
  assert.equal(getTask(db, 'SC-1').status, 'working', 'his message reopens it while the reply runs');
  tasks.update('SC-1', { summary: "Not done: Acme Supplies' 3.1.3 download still contains 3.1.2." });
  adapter.status[run.id] = { status: 'completed' };
  await until(() => getTask(db, 'SC-1').status === 'waiting');
  const back = getTask(db, 'SC-1');
  assert.equal(back.check_at, Date.parse(check));
  assert.equal(back.give_up_at, Date.parse(giveUp));
  assert.equal(back.waiting_on, 'Jordan at Acme Supplies');
  assert.equal(back.summary, "Not done: Acme Supplies' 3.1.3 download still contains 3.1.2.", 'the reply\'s new summary stays');
  assert.match(view(db, tasks, 'SC-1').waiting.log[0].what, /Put back to Waiting after the reply/);
  await tick(80);
  assert.equal(adapter.runs.filter((r) => /nothing running/.test(r.input)).length, 0, 'no nudge turn');
});

test('a reply that changes the status keeps its change; a reply from Needs you is not put back', async (t) => {
  const { db, adapter, tasks } = await fixture(t);
  tasks.update('SC-1', { status: 'waiting', ...WAIT() });
  await tasks.message('SC-1', 'Is this done?');
  await until(() => adapter.runs.length === 1);
  tasks.update('SC-1', { status: 'review', summary: 'Yes', result: 'shipped', purpose: 'p', next_step: 'nothing' });
  adapter.status.run_1 = { status: 'completed' };
  await tick(80);
  assert.equal(getTask(db, 'SC-1').status, 'review');
  // From Needs you (an answer), Working with nothing running gets the usual nudge, not a restore.
  tasks.update('SC-1', { status: 'needs_you', needs: 'Pick one', options: ['A', 'B'] });
  await tasks.message('SC-1', 'A');
  await until(() => adapter.runs.length === 2);
  adapter.status.run_2 = { status: 'completed' };
  await until(() => adapter.runs.length === 3);
  assert.match(adapter.runs[2].input, /still marked Working and nothing running/);
});

test('the owner\'s message goes straight through the run line, past the limit; the app\'s own work still waits', async () => {
  const db = openDb(':memory:');
  writeLimit(db, 1);
  const slots = createSlots({ db, holders: () => [99], log: quiet });
  let workStarted = false;
  slots.acquire({ id: 1, ref: 'T-1', priority: 'normal' }).then(() => (workStarted = true)).catch(() => {});
  const release = await Promise.race([slots.acquire({ id: 2, ref: 'T-2', priority: 'low' }, { owner: true, force: true }), tick(50).then(() => null)]);
  assert.equal(typeof release, 'function', 'a forced owner message never waits');
  release();
  await tick(20);
  assert.equal(workStarted, false, 'other work still waits for a free slot');
  assert.deepEqual(slots.queue().map((w) => w.ref), ['T-1']);
});

test('with every run slot taken, the owner\'s message on a Waiting task starts at once; a new task still waits its turn', async (t) => {
  const db = openDb(':memory:');
  importSeed(db, seed);
  writeLimit(db, 1);
  const adapter = fakeAgent();
  const tasks = settling(createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10, slotsOn: true }));
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Long build', brief: 'Build it', start: true });
  await until(() => adapter.runs.length === 1); // holds the only slot
  await tasks.create({ brand: 'SC', title: 'Supplier wait', brief: 'b', start: false });
  tasks.update('SC-2', { status: 'waiting', ...WAIT() });
  await tasks.create({ brand: 'SC', title: 'Queued work', brief: 'Other work', start: true });
  await tick(60);
  assert.equal(adapter.runs.length, 1, 'the new task waits in line');
  await tasks.message('SC-2', 'Is this done?');
  await until(() => adapter.runs.some((r) => r.input === 'Is this done?'), 1000);
  assert.ok(!adapter.runs.some((r) => r.input === 'Other work'), 'the line is otherwise unchanged');
  adapter.runs.forEach((r) => (adapter.status[r.id] = { status: 'completed' }));
});

test('Working on our own scheduled job: checked daily, not every four hours; any other worker or no job keeps the four-hour check', async (t) => {
  const { db, tasks } = await fixture(t);
  const id = getTask(db, 'SC-1').id;
  db.prepare("INSERT INTO task_runs(run_id,task_id,kind,status,created_at,ended_at) VALUES ('r0',?,'start','completed',?,?)").run(id, Date.now() - 5 * H, Date.now() - 5 * H);
  tasks.update('SC-1', { summary: 'Round 2 sending via the daily send routine' });
  const age = (ms) => db.prepare('UPDATE tasks SET created_at = ?, updated_at = ? WHERE id = ?').run(Date.now() - ms, Date.now() - ms, id);
  // It runs (a routine that has run since the last check gets the daily check; one that never runs, the weekly one).
  db.prepare("INSERT INTO task_types (name, cron_job_id, enabled, schedule, last_run_at) VALUES ('Outreach daily send', 'send00000001', 1, '28 7 * * *', ?)").run(new Date(Date.now() - H).toISOString());
  createWorkers({ db, adapter: {}, log: quiet }).attach('SC-1', { kind: 'cron_job', id: 'send00000001', title: 'Outreach daily send' });
  db.prepare("UPDATE workers SET status = 'scheduled' WHERE task_id = ?").run(id);
  age(5 * H);
  assert.deepEqual(findDue(db), [], 'carried by its scheduled job: not due at four hours');
  age(25 * H);
  assert.match(findDue(db)[0].why, /carried by its scheduled job, had not been independently checked for a day/);
  // The job turned off: back to the normal four-hour check.
  db.prepare("UPDATE task_types SET enabled = 0 WHERE cron_job_id = 'send00000001'").run();
  age(5 * H);
  assert.match(findDue(db)[0].why, /four hours/);
});

test('give-up date passed while every run slot is busy: the sweep puts it to the owner without a review, saying no fresh check ran', async (t) => {
  const { db, adapter, tasks } = await fixture(t);
  tasks.update('SC-1', { status: 'waiting', summary: 'Waiting on Acme', ...WAIT({ waiting_on: 'Acme support' }) });
  db.prepare('UPDATE tasks SET give_up_at = ?, check_at = ? WHERE ref = ?').run(Date.now() - 60_000, Date.now() - 120_000, 'SC-1');
  // Reviews are turned away (Hermes / the run line is full) and held back for the next sweep.
  db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES ('review_retry_at',?)").run(String(Date.now() + H));
  const busyTasks = { ...tasks, review: async () => 'busy', giveUp: tasks.giveUp };
  const r = createReview({ db, tasks: busyTasks, log: quiet });
  await r.sweep();
  await until(() => getTask(db, 'SC-1').status === 'needs_you');
  const card = view(db, tasks, 'SC-1');
  assert.match(card.needs, /^The wait on Acme support passed its give-up date/);
  assert.match(card.context, /Every run slot was busy at the give-up date, so no fresh check could run/);
  assert.equal(adapter.runs.length, 0);
  r.stop?.();
});

// A check sent just past the give-up time was refused with no way to fix it
// (6 refusals over 6 tasks). A check after the give-up time is never reached, since the wait is
// reviewed at the give-up time, so the app sets check_at to the give-up time and says so.
test('a check after the give-up time is set to the give-up time, and the result says so', async (t) => {
  const { db, tasks } = await fixture(t);
  const giveUp = new Date(Date.now() + 4 * H).toISOString();
  const late = new Date(Date.parse(giveUp) + 5 * 60_000).toISOString();
  const r = tasks.update('SC-1', { status: 'waiting', summary: 'Waiting on Acme Supplies', waiting_on: 'Jordan at Acme Supplies', check_at: late, give_up_at: giveUp, owner_action: 'nothing', our_action: 'nothing' });
  const row = getTask(db, 'SC-1');
  assert.equal(row.status, 'waiting');
  assert.equal(row.check_at, Date.parse(giveUp), 'check_at brought back to the give-up time');
  assert.match(r.check_at_moved, /was after the give-up time, so it was set to the give-up time/);
  // A later check on a task already Waiting is brought back the same way.
  const r2 = tasks.update('SC-1', { status: 'waiting', summary: 'Checked, nothing yet', check_at: new Date(Date.parse(giveUp) + 72 * H).toISOString() });
  assert.equal(getTask(db, 'SC-1').check_at, Date.parse(giveUp));
  assert.ok(r2.check_at_moved);
  // A check at or before the give-up time is kept as sent, with no note.
  const early = new Date(Date.now() + H).toISOString();
  const r3 = tasks.update('SC-1', { status: 'waiting', summary: 's', check_at: early });
  assert.equal(getTask(db, 'SC-1').check_at, Date.parse(early));
  assert.equal(r3.check_at_moved, undefined);
});
