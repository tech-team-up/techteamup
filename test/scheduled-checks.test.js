import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorkers } from '../src/workers.js';
import { runInstructions } from '../src/tasks.js';
import { workerCard } from '../src/views.js';
import { getTask } from '../src/db.js';
import { setup, quiet, until } from './helpers.js';

// A scheduled check (cron job) attached to a task is only "running" while one of its runs is
// actually going. Between runs, or before a dated run, it is scheduled: it does not stop the
// task going for review.

const DAY = 86400_000;
const job = (db, id, { enabled = 1, next = new Date(Date.now() + 3 * DAY).toISOString() } = {}) =>
  db.prepare('INSERT INTO task_types (name, cron_job_id, enabled, next_run_at) VALUES (?, ?, ?, ?)').run(`Job ${id}`, id, enabled, next);
const runStarted = (db, id, sid, startedSec = Date.now() / 1000 - 60) =>
  db.prepare('INSERT INTO cron_runs (session_id, cron_job_id, started_at, last_active) VALUES (?, ?, ?, ?)').run(sid, id, startedSec, startedSec);
const runEnded = (db, sid) => db.prepare('UPDATE cron_runs SET ended_at = ?, last_active = ? WHERE session_id = ?').run(Date.now() / 1000, Date.now() / 1000, sid);
const review = { status: 'review', result: 'Delivered, routine carries the rest', purpose: 'So the owner gets X', notify: false };

async function fixture(t) {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  adapter.session = async (id) => ({ id });
  adapter.children = async () => [];
  adapter.recentMessages = async () => [];
  const workers = createWorkers({ db, adapter, log: quiet, claudeDir: '/nonexistent', codexDir: '/nonexistent' });
  await tasks.create({ brand: 'SYS', project: 'Servers', title: 'Delivered work', brief: 'b', start: false });
  tasks.update('SYS-1', { status: 'working', summary: 'Built it', notify: false });
  return { db, tasks, workers };
}

test('a scheduled check waiting for a run days away does not block review, even straight after attaching', async (t) => {
  const { db, tasks, workers } = await fixture(t);
  job(db, 'aaaa00000001');
  workers.attach('SYS-1', { kind: 'cron_job', id: 'aaaa00000001', title: "Jordan's follow-up (Tue 27 Oct 10:00)" });
  // Before any refresh has read the job: the review guard reads it live.
  assert.equal(tasks.update('SYS-1', review).status, 'review');
  await workers.refresh(getTask(db, 'SYS-1').id);
  const w = workers.get('SYS-1', 1);
  assert.equal(w.status, 'scheduled');
  assert.equal(w.ended_at, null);
});

test('a scheduled check with a run in progress holds review until the run ends; after the run it is scheduled again', async (t) => {
  const { db, tasks, workers } = await fixture(t);
  job(db, 'bbbb00000001', { next: new Date(Date.now() + 7 * DAY).toISOString() });
  workers.attach('SYS-1', { kind: 'cron_job', id: 'bbbb00000001', title: 'Weekly review-reply check' });
  runStarted(db, 'bbbb00000001', 'cron_bbbb00000001_20261024_090000');
  await workers.refresh(getTask(db, 'SYS-1').id);
  assert.equal(workers.get('SYS-1', 1).status, 'running');
  // Held, not refused: the task stays Working while the run goes on.
  const held = tasks.update('SYS-1', review);
  assert.equal(held.status, 'working');
  assert.match(held.review_held, /goes for review by itself[\s\S]*the moment its scheduled check SYS-1\/1[\s\S]*don't send it again/);
  runEnded(db, 'cron_bbbb00000001_20261024_090000');
  // Live read: a run that has just ended no longer blocks, before the next refresh.
  assert.equal(tasks.update('SYS-1', review).status, 'review');
  await workers.refresh(getTask(db, 'SYS-1').id);
  assert.equal(workers.get('SYS-1', 1).status, 'scheduled');
  // A recurring job going back to scheduled is not a worker ending: it wakes nobody.
  assert.equal(await workers.pending(getTask(db, 'SYS-1')), null);
  // Paused or removed: finished, which is an ending.
  db.prepare("UPDATE task_types SET enabled = 0 WHERE cron_job_id = 'bbbb00000001'").run();
  await workers.refresh(getTask(db, 'SYS-1').id);
  assert.equal(workers.get('SYS-1', 1).status, 'finished');
});

test('other workers still block review, and the refusal says a scheduled job does not', async (t) => {
  const { db, tasks, workers } = await fixture(t);
  workers.attach('SYS-1', { kind: 'claude_code', id: 'nonexistent-x', title: 'Build' });
  db.prepare("UPDATE workers SET manual = 1 WHERE task_id = ?").run(getTask(db, 'SYS-1').id);
  assert.throws(() => tasks.update('SYS-1', review), /is still running[\s\S]*scheduled check that is only waiting for its next run does not block review/);
});

test('a scheduled check set to running by hand still follows its job; one ended by hand stays ended', async (t) => {
  const { db, workers } = await fixture(t);
  job(db, 'cccc00000001');
  workers.attach('SYS-1', { kind: 'cron_job', id: 'cccc00000001', title: 'Daily posts' });
  workers.update('SYS-1', 1, { status: 'running', note: 'Paused until the rewrites pass' });
  await workers.refresh(getTask(db, 'SYS-1').id);
  assert.equal(workers.get('SYS-1', 1).status, 'scheduled');
  workers.update('SYS-1', 1, { status: 'finished', note: 'done watching' });
  await workers.refresh(getTask(db, 'SYS-1').id);
  assert.equal(workers.get('SYS-1', 1).status, 'finished');
});

test('a scheduled check reads as Scheduled with its next run, not Running', () => {
  const next = new Date(Date.now() + 3 * DAY).toISOString();
  const html = workerCard('SC-58', { n: 1, kind: 'cron_job', status: 'scheduled', title: 'Follow-up', started_at: Date.now() - DAY, next_run_at: next });
  assert.match(html, />Scheduled</);
  assert.doesNotMatch(html, /Running/);
  assert.match(html, /Next run/);
});

test('run instructions tell the assistant a scheduled job does not hold up review', () => {
  const text = runInstructions({ ref: 'SYS-1', title: 't', url: 'u' }, 'https://x');
  assert.match(text, /scheduled check only blocks review while one of its runs is going/i);
  assert.match(text, /task_type_set/);
});

// A send for review refused because the scheduled check was mid-run
// used to leave the retry to the agent alone; its turn ended before the run did and nothing
// woke the task, so finished work could sit Working overnight. The refusal is now remembered on the
// check, and the task gets a turn as soon as that run ends so it can send it again. A review
// held mid-run now goes through by itself; the turn is left for a run that failed.
test('a review held while a scheduled check runs, whose run then fails, gives the task a turn when that run ends', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  adapter.session = async (id) => ({ id });
  adapter.children = async () => [];
  adapter.recentMessages = async () => [];
  const workers = createWorkers({ db, adapter, log: quiet, claudeDir: '/nonexistent', codexDir: '/nonexistent', onSettle: (taskId, info) => tasks.resumeForWorkers(taskId, info) });
  await tasks.create({ brand: 'SYS', project: 'Servers', title: 'Weekly pass', brief: 'b', start: false });
  tasks.update('SYS-1', { status: 'working', summary: 'Pass finished', notify: false });
  db.prepare("UPDATE tasks SET session_id = 'sess_sys1' WHERE ref = 'SYS-1'").run();
  job(db, 'dddd00000001', { next: new Date(Date.now() + 7 * DAY).toISOString() });
  workers.attach('SYS-1', { kind: 'cron_job', id: 'dddd00000001', title: 'Weekly security pass' });
  runStarted(db, 'dddd00000001', 'cron_dddd00000001_20261110_203000');
  await workers.refresh(getTask(db, 'SYS-1').id);
  assert.equal(tasks.update('SYS-1', review).status, 'working');
  // While the run goes on nothing wakes it.
  assert.equal(await workers.pending(getTask(db, 'SYS-1')), null);
  // The run ends: back to scheduled, which on its own wakes nobody, but the refused review does.
  runEnded(db, 'cron_dddd00000001_20261110_203000');
  db.prepare("UPDATE task_types SET last_status = 'error', last_run_at = ? WHERE cron_job_id = 'dddd00000001'").run(new Date().toISOString());
  await workers.refresh(getTask(db, 'SYS-1').id);
  assert.equal(workers.get('SYS-1', 1).status, 'scheduled');
  const p = await workers.pending(getTask(db, 'SYS-1'));
  assert.equal(p?.kind, 'review_held');
  assert.deepEqual(p.held.map((w) => w.n), [1]);
  const before = adapter.runs.length;
  await workers.settle();
  await until(() => adapter.runs.length > before);
  const input = adapter.runs.at(-1).input;
  assert.match(input, /SYS-1\/1 "Weekly security pass"[\s\S]*run has ended/);
  assert.match(input, /send it for review again now/);
  // Woken once: the turn it got takes the held review off, so the pass doesn't wake it again.
  await until(() => workers.get('SYS-1', 1).review_held_at == null);
  // And the resend now goes through.
  const id = adapter.runs.at(-1).id;
  adapter.status[id] = { status: 'completed' };
  await until(() => db.prepare('SELECT status FROM task_runs WHERE run_id = ?').get(id)?.status === 'completed');
  assert.equal(await workers.pending(getTask(db, 'SYS-1')), null);
  assert.equal(tasks.update('SYS-1', review).status, 'review');
});

test('a review that goes through after a hold takes the hold off, so nothing wakes the task later', async (t) => {
  const { db, tasks, workers } = await fixture(t);
  db.prepare("UPDATE tasks SET session_id = 'sess_sys1' WHERE ref = 'SYS-1'").run();
  job(db, 'eeee00000001', { next: new Date(Date.now() + 7 * DAY).toISOString() });
  workers.attach('SYS-1', { kind: 'cron_job', id: 'eeee00000001', title: 'Weekly check' });
  runStarted(db, 'eeee00000001', 'cron_eeee00000001_20261110_090000');
  await workers.refresh(getTask(db, 'SYS-1').id);
  assert.equal(tasks.update('SYS-1', review).status, 'working');
  runEnded(db, 'cron_eeee00000001_20261110_090000');
  // The agent waited inside its own turn and resent it.
  assert.equal(tasks.update('SYS-1', review).status, 'review');
  await workers.refresh(getTask(db, 'SYS-1').id);
  assert.equal(workers.get('SYS-1', 1).review_held_at, null);
  assert.equal(await workers.pending(getTask(db, 'SYS-1')), null);
});

test('the run instructions say a review sent mid-run is held until the scheduled run ends', () => {
  const text = runInstructions({ ref: 'SYS-1', title: 'x', tags: [] }, 'https://app.test');
  assert.match(text, /while one of its runs is going is held and goes through by itself the moment that run ends/);
});

// A task can attach recurring routines to see their next run; they may run within minutes
// and nothing would wake the task for hours, because a recurring check only goes back
// to Scheduled. The first run that starts after it was attached now wakes a Working task once.
test('a recurring check attached to a Working task wakes it once after its first run, then never again', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  adapter.session = async (id) => ({ id });
  adapter.children = async () => [];
  adapter.recentMessages = async () => [];
  const workers = createWorkers({ db, adapter, log: quiet, claudeDir: '/nonexistent', codexDir: '/nonexistent', onSettle: (taskId, info) => tasks.resumeForWorkers(taskId, info) });
  await tasks.create({ brand: 'SYS', project: 'Servers', title: 'Move reports', brief: 'b', start: false });
  tasks.update('SYS-1', { status: 'working', summary: 'Waiting to see the next run land', notify: false });
  db.prepare("UPDATE tasks SET session_id = 'sess_sys1' WHERE ref = 'SYS-1'").run();
  job(db, 'ffff00000001', { next: new Date(Date.now() + 3600_000).toISOString() });
  workers.attach('SYS-1', { kind: 'cron_job', id: 'ffff00000001', title: '17:42 reconciler run: proof it lands here' });
  // Nothing has run since it was attached: nothing to wake it for.
  assert.equal(await workers.pending(getTask(db, 'SYS-1')), null);
  runStarted(db, 'ffff00000001', 'cron_ffff00000001_20261117_174200', Date.now() / 1000 + 0.5);
  runEnded(db, 'cron_ffff00000001_20261117_174200');
  await workers.refresh(getTask(db, 'SYS-1').id);
  assert.equal(workers.get('SYS-1', 1).status, 'scheduled');
  const p = await workers.pending(getTask(db, 'SYS-1'));
  assert.equal(p?.kind, 'checked');
  assert.ok(workers.get('SYS-1', 1).first_run_at > 0);
  // Once only: later runs of the routine wake nobody.
  assert.equal(await workers.pending(getTask(db, 'SYS-1')), null);
  const before = adapter.runs.length;
  await tasks.resumeForWorkers(getTask(db, 'SYS-1').id, p);
  await until(() => adapter.runs.length > before);
  assert.match(adapter.runs.at(-1).input, /recurring scheduled check SYS-1\/1 "17:42 reconciler run: proof it lands here" on SYS-1 ran since you attached it/);
});

// A scheduled check's own run can finish the asked-for work and send its task for review, which
// used to be refused because that same run was going. The task then needed
// another turn after the run just to resend it. The app can't tell which session is calling (one shared
// token), so a review sent mid-run is held and applied the moment the run ends, with no extra turn.
function heldFixture(t) {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  adapter.session = async (id) => ({ id });
  adapter.children = async () => [];
  adapter.recentMessages = async () => [];
  const workers = createWorkers({ db, adapter, log: quiet, claudeDir: '/nonexistent', codexDir: '/nonexistent', onSettle: (taskId, info) => tasks.resumeForWorkers(taskId, info) });
  return { db, adapter, tasks, workers };
}

test("a scheduled check's own run sending its task for review is held, then goes to review by itself when the run ends, with no extra turn", async (t) => {
  const { db, adapter, tasks, workers } = heldFixture(t);
  await tasks.create({ brand: 'SYS', project: 'Servers', title: 'Send the quotes once credits land', brief: 'b', start: false });
  tasks.update('SYS-1', { status: 'working', summary: 'Watching for the credits', notify: false });
  db.prepare("UPDATE tasks SET session_id = 'sess_sys1' WHERE ref = 'SYS-1'").run();
  job(db, 'ffff00000001', { next: new Date(Date.now() + DAY).toISOString() });
  workers.attach('SYS-1', { kind: 'cron_job', id: 'ffff00000001', title: "Send Chris's quotes once credits land" });
  runStarted(db, 'ffff00000001', 'cron_ffff00000001_20261118_110900');
  await workers.refresh(getTask(db, 'SYS-1').id);
  // The run itself, mid-run, closes its task: accepted, not an error.
  const r = tasks.update('SYS-1', { status: 'review', summary: 'Quotes sent', result: 'Both quotes sent 11:14 and 11:16', purpose: 'So both customers have their quotes', notify: false });
  assert.equal(r.status, 'working');
  assert.equal(r.summary, 'Quotes sent');
  assert.match(r.review_held, /goes for review by itself/);
  assert.equal(getTask(db, 'SYS-1').status, 'working');
  assert.equal(await workers.pending(getTask(db, 'SYS-1')), null);
  // The run ends: the same review goes through, and no turn is spent resending it.
  runEnded(db, 'cron_ffff00000001_20261118_110900');
  await workers.refresh(getTask(db, 'SYS-1').id);
  const before = adapter.runs.length;
  await workers.settle();
  await until(() => getTask(db, 'SYS-1').status === 'review');
  const done = getTask(db, 'SYS-1');
  assert.equal(done.result, 'Both quotes sent 11:14 and 11:16');
  assert.equal(done.purpose, 'So both customers have their quotes');
  assert.equal(adapter.runs.length, before);
  const w = workers.get('SYS-1', 1);
  assert.equal(w.review_held_at, null);
  assert.equal(w.review_held_args, null);
  assert.equal(await workers.pending(getTask(db, 'SYS-1')), null);
});

test('a status set after a held review drops it, so the run ending does not send the task for review', async (t) => {
  const { db, adapter, tasks, workers } = heldFixture(t);
  await tasks.create({ brand: 'SYS', project: 'Servers', title: 'Weekly pass', brief: 'b', start: false });
  tasks.update('SYS-1', { status: 'working', summary: 'Pass running', notify: false });
  db.prepare("UPDATE tasks SET session_id = 'sess_sys1' WHERE ref = 'SYS-1'").run();
  job(db, 'ffff00000002', { next: new Date(Date.now() + 7 * DAY).toISOString() });
  workers.attach('SYS-1', { kind: 'cron_job', id: 'ffff00000002', title: 'Weekly compliance run' });
  runStarted(db, 'ffff00000002', 'cron_ffff00000002_20261118_203000');
  await workers.refresh(getTask(db, 'SYS-1').id);
  assert.equal(tasks.update('SYS-1', review).status, 'working');
  // Something changed before the run ended: the agent puts it back to Working with a new line.
  tasks.update('SYS-1', { status: 'working', summary: 'Found a fault, fixing it', notify: false });
  assert.equal(workers.get('SYS-1', 1).review_held_args, null);
  runEnded(db, 'cron_ffff00000002_20261118_203000');
  await workers.refresh(getTask(db, 'SYS-1').id);
  const before = adapter.runs.length;
  await workers.settle();
  assert.equal(getTask(db, 'SYS-1').status, 'working');
  assert.equal(adapter.runs.length, before);
});

test('the owner writing in drops a held review: their turn decides the status', async (t) => {
  const { db, tasks, workers } = heldFixture(t);
  await tasks.create({ brand: 'SYS', project: 'Servers', title: 'Weekly pass', brief: 'b', start: false });
  tasks.update('SYS-1', { status: 'working', summary: 'Pass running', notify: false });
  db.prepare("UPDATE tasks SET session_id = 'sess_sys1' WHERE ref = 'SYS-1'").run();
  job(db, 'ffff00000003', { next: new Date(Date.now() + 7 * DAY).toISOString() });
  workers.attach('SYS-1', { kind: 'cron_job', id: 'ffff00000003', title: 'Weekly compliance run' });
  runStarted(db, 'ffff00000003', 'cron_ffff00000003_20261118_203000');
  await workers.refresh(getTask(db, 'SYS-1').id);
  assert.equal(tasks.update('SYS-1', review).status, 'working');
  assert.ok(workers.get('SYS-1', 1).review_held_args);
  await tasks.message('SYS-1', 'Hold on, also check the Harbour Coffee one');
  assert.equal(workers.get('SYS-1', 1).review_held_args, null);
});

test('a held review is applied when the run ends even on a task with no session of its own', async (t) => {
  const { db, tasks, workers } = heldFixture(t);
  await tasks.create({ brand: 'SYS', project: 'Servers', title: 'Filed for a routine', brief: 'b', start: false });
  tasks.update('SYS-1', { status: 'working', summary: 'Routine doing it', notify: false });
  db.prepare("UPDATE tasks SET session_id = NULL WHERE ref = 'SYS-1'").run();
  job(db, 'ffff00000004', { next: new Date(Date.now() + DAY).toISOString() });
  workers.attach('SYS-1', { kind: 'cron_job', id: 'ffff00000004', title: 'One-off sender' });
  runStarted(db, 'ffff00000004', 'cron_ffff00000004_20261118_120000');
  await workers.refresh(getTask(db, 'SYS-1').id);
  assert.equal(tasks.update('SYS-1', review).status, 'working');
  runEnded(db, 'cron_ffff00000004_20261118_120000');
  await workers.refresh(getTask(db, 'SYS-1').id);
  await workers.settle();
  await until(() => getTask(db, 'SYS-1').status === 'review');
});

// Without care, the app applies the held review, then the one-off check finishing seconds later
// wakes the task for a turn about the run it had already closed.
test('a one-off check whose held review was applied wakes nobody when it then finishes; a later run would', async (t) => {
  const { db, adapter, tasks, workers } = heldFixture(t);
  await tasks.create({ brand: 'SYS', project: 'Servers', title: 'Send the quote once paid', brief: 'b', start: false });
  tasks.update('SYS-1', { status: 'working', summary: 'Watching', notify: false });
  db.prepare("UPDATE tasks SET session_id = 'sess_sys1' WHERE ref = 'SYS-1'").run();
  job(db, 'ffff00000005', { next: new Date(Date.now() + DAY).toISOString() });
  workers.attach('SYS-1', { kind: 'cron_job', id: 'ffff00000005', title: 'One-off sender' });
  runStarted(db, 'ffff00000005', 'cron_ffff00000005_20261119_084400');
  await workers.refresh(getTask(db, 'SYS-1').id);
  assert.equal(tasks.update('SYS-1', review).status, 'working');
  runEnded(db, 'cron_ffff00000005_20261119_084400');
  await workers.refresh(getTask(db, 'SYS-1').id);
  await workers.settle();
  await until(() => getTask(db, 'SYS-1').status === 'review');
  // The one-off job is then gone: the check finishes.
  db.prepare("UPDATE task_types SET enabled = 0, last_status = 'removed', next_run_at = NULL WHERE cron_job_id = 'ffff00000005'").run();
  await workers.refresh(getTask(db, 'SYS-1').id);
  assert.equal(workers.get('SYS-1', 1).status, 'finished');
  const before = adapter.runs.length;
  assert.equal(await workers.pending(getTask(db, 'SYS-1')), null);
  await workers.settle();
  assert.equal(adapter.runs.length, before);
});

test("a run that sends its own task for review straight away (not held) wakes nobody when the one-off check then finishes; a run started after review does", async (t) => {
  const { db, adapter, tasks, workers } = heldFixture(t);
  await tasks.create({ brand: 'SYS', project: 'Servers', title: 'Follow up on Tuesday', brief: 'b', start: false });
  tasks.update('SYS-1', { status: 'working', summary: 'Watching', notify: false });
  db.prepare("UPDATE tasks SET session_id = 'sess_sys1' WHERE ref = 'SYS-1'").run();
  job(db, 'ffff00000006', { next: new Date(Date.now() + DAY).toISOString() });
  workers.attach('SYS-1', { kind: 'cron_job', id: 'ffff00000006', title: 'One-off sender' });
  // The app has not seen the run start yet (cron sync lag): the run's review goes straight through.
  assert.equal(tasks.update('SYS-1', review).status, 'review');
  runStarted(db, 'ffff00000006', 'cron_ffff00000006_20261119_085400', Date.now() / 1000 - 30);
  runEnded(db, 'cron_ffff00000006_20261119_085400');
  db.prepare("UPDATE task_types SET enabled = 0, last_status = 'removed', next_run_at = NULL WHERE cron_job_id = 'ffff00000006'").run();
  await workers.refresh(getTask(db, 'SYS-1').id);
  assert.equal(workers.get('SYS-1', 1).status, 'finished');
  assert.equal(await workers.pending(getTask(db, 'SYS-1')), null);
  const before = adapter.runs.length;
  await workers.settle();
  assert.equal(adapter.runs.length, before);
  // A dated check whose run starts after the task went for review still wakes it when it ends.
  job(db, 'ffff00000007', { next: new Date(Date.now() + DAY).toISOString() });
  workers.attach('SYS-1', { kind: 'cron_job', id: 'ffff00000007', title: 'Tuesday follow-up' });
  await workers.refresh(getTask(db, 'SYS-1').id);
  runStarted(db, 'ffff00000007', 'cron_ffff00000007_20261124_100000', Date.now() / 1000 + 1);
  runEnded(db, 'cron_ffff00000007_20261124_100000');
  db.prepare("UPDATE task_types SET enabled = 0, last_status = 'removed', next_run_at = NULL WHERE cron_job_id = 'ffff00000007'").run();
  await workers.refresh(getTask(db, 'SYS-1').id);
  const p = await workers.pending(getTask(db, 'SYS-1'));
  assert.equal(p?.kind, 'worker');
  assert.deepEqual(p.ended.map((w) => w.n), [2]);
});
