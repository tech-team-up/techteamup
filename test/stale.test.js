import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask } from '../src/db.js';
import { createReview, findDue, dueReason, NEVER_STARTED_MS, STALE_MS, UNANSWERED_MS, IDLE_MS, WAITING_FALLBACK_MS } from '../src/stale.js';
import { createWorkers } from '../src/workers.js';
import { buildTimeline, runInput } from '../src/timeline.js';
import { quiet, setup, until, tick, WAIT } from './helpers.js';

const HOUR = 3600_000;
const age = (db, ref, ms) => db.prepare('UPDATE tasks SET created_at = ?, updated_at = ? WHERE ref = ?').run(Date.now() - ms, Date.now() - ms, ref);
const runOf = (db, id) => db.prepare('SELECT * FROM task_runs WHERE run_id = ?').get(id);
async function fixture(t, title = 'Task') {
  const f = setup();
  t.after(() => f.tasks.stop());
  await f.tasks.create({ brand: 'SC', title, brief: 'b', start: false });
  return f;
}
const due = (db, ms = 0) => findDue(db, { now: Date.now() + ms }).map((s) => s.ref);

test('Working: blank summary after an hour; independent four-hour clock cannot be hidden by activity', async (t) => {
  const { db, tasks } = await fixture(t);
  // A task that has had its first run (one never started is covered by its own test below).
  db.prepare("INSERT INTO task_runs(run_id,task_id,kind,status,created_at,ended_at) VALUES ('r0',?,'start','completed',?,?)").run(getTask(db, 'SC-1').id, Date.now() - 5 * HOUR, Date.now() - 5 * HOUR);
  age(db, 'SC-1', HOUR / 2);
  assert.deepEqual(due(db), []);
  age(db, 'SC-1', HOUR + 1);
  assert.equal(findDue(db)[0].code, 'no_summary');
  tasks.update('SC-1', { summary: 'A current summary' });
  assert.deepEqual(due(db), []);
  age(db, 'SC-1', STALE_MS + 1);
  tasks.update('SC-1', { summary: 'Recent but not proof the work is unfinished' });
  assert.equal(findDue(db)[0].code, 'working_review');
  const id = getTask(db, 'SC-1').id;
  createWorkers({ db, adapter: {}, log: quiet }).attach('SC-1', { kind: 'cron_job', id: 'daily', title: 'Daily check' });
  assert.deepEqual(due(db), ['SC-1']); // even a running-looking worker cannot hide it
  db.prepare('INSERT INTO queued(task_id,text,created_at) VALUES (?,?,?)').run(id, 'owner first', Date.now());
  assert.deepEqual(due(db), []);
});

test('Waiting: past check date is due; the daily audit is the routine, so the app falls back only after two untouched days', async (t) => {
  const { db, tasks } = await fixture(t);
  tasks.update('SC-1', { status: 'waiting', ...WAIT(), summary: 'Supplier reply' });
  assert.deepEqual(due(db), []);
  tasks.update('SC-1', { check_at: new Date(Date.now() - HOUR).toISOString() });
  assert.equal(findDue(db)[0].code, 'check_at');
  tasks.update('SC-1', { check_at: new Date(Date.now() + HOUR).toISOString() });
  assert.deepEqual(due(db), []);
  assert.throws(() => tasks.update('SC-1', { check_at: null }), /check_at is missing/); // Waiting always has its next check
  tasks.update('SC-1', { check_at: new Date(Date.now() + 3 * 86400_000).toISOString() });
  age(db, 'SC-1', IDLE_MS + 1);
  assert.deepEqual(due(db), []); // a day untouched: the routine's daily audit owns it
  age(db, 'SC-1', WAITING_FALLBACK_MS + 1);
  assert.equal(findDue(db)[0].code, 'waiting');
  assert.match(findDue(db)[0].why, /two days/);
  assert.ok(findDue(db)[0].at <= Date.now());
  tasks.update('SC-1', { summary: 'Routine checked the supplier today', notify: false });
  assert.deepEqual(due(db), []); // the routine's update counts as a check
  assert.throws(() => tasks.update('SC-1', { check_at: 'tomorrow' }), /ISO/);
  assert.throws(() => tasks.update('SC-1', { check_at: '2026-10-22T10:00:00' }), /timezone/);
});

test('Needs you: not a reminder; unanswered at 12h, then daily; summary edits do not reset question age', async (t) => {
  const { db, tasks } = await fixture(t);
  tasks.update('SC-1', { status: 'needs_you', needs: 'Approve?', options: ['Yes', 'No'], summary: 'Your decision' });
  assert.deepEqual(due(db), []);
  db.prepare('UPDATE tasks SET needs_at = ?').run(Date.now() - UNANSWERED_MS - 1);
  tasks.update('SC-1', { summary: 'Same question', notify: false });
  assert.equal(findDue(db)[0].code, 'unanswered');
  const id = getTask(db, 'SC-1').id;
  db.prepare("INSERT INTO task_runs(run_id,task_id,kind,status,created_at,ended_at) VALUES ('old',?,'review','completed',?,?)").run(id, Date.now(), Date.now());
  assert.deepEqual(due(db), []);
  assert.deepEqual(due(db, IDLE_MS + 1), ['SC-1']);
  tasks.update('SC-1', { status: 'done', summary: 'Answered elsewhere', result: 'Evidence' });
  assert.deepEqual(due(db, IDLE_MS + 1), []);
});

test('review runs in own session without flipping status; unchanged question set and alerts preserved', async (t) => {
  const { db, tasks, adapter, sent } = await fixture(t);
  tasks.update('SC-1', { status: 'needs_you', summary: 'Two decisions', needs: 'Choose', questions: [{ question: 'First?', options: ['A', 'B'] }, { question: 'Second?', options: ['C', 'D'] }] });
  const before = tasks.publicTask(getTask(db, 'SC-1')).questions;
  db.prepare('UPDATE tasks SET needs_at = ?').run(Date.now() - UNANSWERED_MS - 1);
  sent.length = 0;
  await createReview({ db, tasks, log: quiet }).sweep();
  assert.equal(adapter.runs[0].sessionId, getTask(db, 'SC-1').session_id);
  assert.match(adapter.runs[0].input, /owning LIVE systems/);
  assert.match(adapter.runs[0].input, /Do not invent an owner acceptance/);
  assert.match(adapter.runs[0].input, /Ready for review \(status review\) only when the WHOLE request is finished \(next_step "nothing"; a finished stage with more to come is a step confirmation/);
  assert.match(adapter.runs[0].input, /PURPOSE of the request is achieved/);
  assert.match(adapter.runs[0].input, /our own scheduled job, its next run or our own unfinished work is NOT Waiting/);
  assert.match(adapter.runs[0].input, /act on an answer already given/);
  assert.equal(getTask(db, 'SC-1').status, 'needs_you');
  tasks.update('SC-1', { summary: 'Checked, still the same decision', notify: false });
  adapter.status.run_1 = { status: 'completed' };
  await until(() => runOf(db, 'run_1').status === 'completed');
  assert.deepEqual(tasks.publicTask(getTask(db, 'SC-1')).questions, before);
  assert.equal(sent.length, 0);
  assert.equal(JSON.parse(runOf(db, 'run_1').outcome).status, 'needs_you');
  assert.deepEqual(due(db), []);
});

test('review Waiting -> Ready for review and Waiting -> Needs you alert once; unchanged Waiting is silent', async (t) => {
  const { db, tasks, adapter, sent } = await fixture(t);
  tasks.update('SC-1', { status: 'waiting', ...WAIT(), summary: 'Awaiting supplier' });
  age(db, 'SC-1', WAITING_FALLBACK_MS + HOUR);
  const review = createReview({ db, tasks, log: quiet });
  await review.sweep();
  assert.equal(getTask(db, 'SC-1').status, 'waiting');
  tasks.update('SC-1', { summary: 'Checked supplier, no reply', check_at: new Date(Date.now() + IDLE_MS).toISOString(), notify: false });
  adapter.status.run_1 = { status: 'completed' };
  await until(() => runOf(db, 'run_1').status === 'completed');
  assert.equal(sent.length, 0);
  tasks.requestReviews();
  await review.sweep();
  tasks.update('SC-1', { status: 'needs_you', summary: 'Supplier replied', needs: 'Choose quote', options: ['Approve', 'Decline'], context: 'Actual quote' });
  assert.equal(sent.length, 1);
  tasks.update('SC-1', { summary: 'Same decision', notify: false });
  assert.equal(sent.length, 1);
  adapter.status.run_2 = { status: 'completed' };
  await until(() => runOf(db, 'run_2').status === 'completed');
  await tasks.create({ brand: 'SC', title: 'Finished elsewhere', brief: 'b', start: false });
  tasks.update('SC-2', { status: 'waiting', ...WAIT(), summary: 'Awaiting release' });
  age(db, 'SC-2', WAITING_FALLBACK_MS + HOUR);
  await review.sweep();
  tasks.update('SC-2', { status: 'review', summary: 'Live verified', result: 'Deployment evidence', purpose: 'Wanted: it released. Now: live.' });
  assert.equal(sent.length, 2);
  assert.match(sent[1], /is ready for your review: Live verified/);
  assert.equal(getTask(db, 'SC-2').check_at, null);
});

test('Ready for review is the owner\'s: reviewed no more often than a question (12h, then daily), and one-off requests skip it', async (t) => {
  const { db, tasks } = await fixture(t);
  tasks.update('SC-1', { status: 'review', summary: 'Built', result: 'r', purpose: 'p' });
  assert.deepEqual(due(db), []);
  assert.deepEqual(due(db, UNANSWERED_MS - 60_000), []);
  // A summary edit while in review does not reset its clock.
  db.prepare('UPDATE tasks SET needs_at = ?').run(Date.now() - UNANSWERED_MS - 1);
  tasks.update('SC-1', { summary: 'Still built', notify: false });
  assert.equal(findDue(db)[0].code, 'unreviewed');
  assert.match(findDue(db)[0].why, /ready for review for over 12 hours/);
  const id = getTask(db, 'SC-1').id;
  db.prepare("INSERT INTO task_runs(run_id,task_id,kind,status,created_at,ended_at) VALUES ('r1',?,'review','completed',?,?)").run(id, Date.now(), Date.now());
  assert.deepEqual(due(db), []);
  assert.deepEqual(due(db, IDLE_MS + 1), ['SC-1']);
  db.prepare('DELETE FROM task_runs').run();
  db.prepare('UPDATE tasks SET needs_at = ?').run(Date.now());
  db.prepare('UPDATE tasks SET review_requested_at = ?').run(Date.now());
  assert.deepEqual(due(db), []);
  assert.equal(tasks.requestReviews().tasks.length, 0);
});

test('two reviews maximum, most overdue first; persisted 429 cooldown also holds across restarts', async (t) => {
  const { db, tasks, adapter } = await fixture(t);
  for (const title of ['b', 'c']) await tasks.create({ brand: 'SC', title, brief: 'b', start: false });
  age(db, 'SC-1', 5 * HOUR); age(db, 'SC-2', 7 * HOUR); age(db, 'SC-3', 6 * HOUR);
  const review = createReview({ db, tasks, log: quiet });
  assert.deepEqual((await review.sweep()).map((s) => s.ref), ['SC-2', 'SC-3']);
  await review.sweep();
  assert.equal(adapter.runs.length, 2);
  tasks.update('SC-2', { status: 'waiting', ...WAIT(), summary: 'Supplier' });
  adapter.status.run_1 = { status: 'completed' };
  await until(() => runOf(db, 'run_1').status === 'completed');
  let attempted = 0;
  const start = adapter.startRun;
  adapter.startRun = async () => { attempted++; const e = new Error('busy'); e.status = 429; throw e; };
  await review.sweep();
  await createReview({ db, tasks, log: quiet }).sweep();
  assert.equal(attempted, 1);
  assert.equal(getTask(db, 'SC-1').status, 'working');
  adapter.startRun = start;
  db.prepare("DELETE FROM meta WHERE key='review_retry_at'").run();
  await review.sweep();
  assert.equal(adapter.runs.length, 3);
});

test('selection rechecked inside task lock; one-off request persists, skips fresh questions and drains busy tasks later', async (t) => {
  const { db, tasks, adapter } = await fixture(t);
  tasks.requestReviews();
  const id = getTask(db, 'SC-1').id;
  assert.equal(findDue(db)[0].code, 'requested');
  db.prepare('INSERT INTO queued(task_id,text,created_at) VALUES (?,?,?)').run(id, 'hello', Date.now());
  assert.equal(await tasks.review('SC-1'), null);
  db.prepare('DELETE FROM queued').run();
  tasks.update('SC-1', { status: 'done', result: 'Already finished' });
  assert.equal(await tasks.review('SC-1'), null);
  assert.equal(adapter.runs.length, 0);
  assert.equal(dueReason(db, getTask(db, 'SC-1')), null);
});

test('unreachable or failed review leaves Waiting and its question alone without alerts or automatic retry runs', async (t) => {
  const { db, tasks, adapter, sent } = await fixture(t);
  tasks.update('SC-1', { status: 'waiting', ...WAIT(), summary: 'Vendor is working' });
  age(db, 'SC-1', WAITING_FALLBACK_MS + HOUR);
  const start = adapter.startRun;
  adapter.startRun = async () => { throw new Error('ECONNREFUSED'); };
  await createReview({ db, tasks, log: quiet }).sweep();
  assert.equal(getTask(db, 'SC-1').status, 'waiting');
  assert.equal(sent.length, 0);
  adapter.startRun = start;
  db.prepare("DELETE FROM meta WHERE key='review_retry_at'").run();
  await createReview({ db, tasks, log: quiet }).sweep();
  adapter.status.run_1 = { status: 'failed' };
  await until(() => runOf(db, 'run_1').status === 'failed');
  await tick();
  assert.equal(adapter.runs.length, 1);
  assert.equal(sent.length, 0);
});

test('a review left Working without actual work triggers the existing owner safety net, not a second run', async (t) => {
  const { db, tasks, adapter, sent } = await fixture(t);
  age(db, 'SC-1', STALE_MS + HOUR);
  await createReview({ db, tasks, log: quiet }).sweep();
  adapter.status.run_1 = { status: 'completed' };
  await until(() => getTask(db, 'SC-1').status === 'needs_you');
  assert.equal(sent.length, 1);
  assert.equal(adapter.runs.length, 1);
});

test('review timeline explains the reason plainly, without refs', () => {
  const items = buildTimeline([{ role: 'user', content: '[TechTeamUp] Reviewing this task because its Waiting status had not been independently checked for a day.\n\nPrivate instructions' }]);
  assert.equal(items.length, 1);
  assert.match(JSON.stringify(items[0]), /Waiting status/);
  assert.doesNotMatch(JSON.stringify(items[0]), /Private instructions/);
});

test('a live review run shows the page one quiet line, never its prompt', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  adapter.streamRun = (id, onEvent, signal) => new Promise((resolve) => signal.addEventListener('abort', resolve));
  await tasks.create({ brand: 'SC', title: 'Live', brief: 'b', start: false });
  const task = getTask(db, 'SC-1');
  db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run('working', task.id);
  const seen = [];
  tasks.hub.on(`task:${task.id}`, (ev) => ev.type === 'run_start' && seen.push(ev));
  const prompt = '[TechTeamUp] Reviewing this task because its Working status had not been independently checked for four hours.\n\nThis is an open-task status review, not a new instruction. Read task_get and set check_at.';
  await tasks.startRun(getTask(db, 'SC-1'), 'review', prompt);
  const live = tasks.liveEvents(task.id);
  for (const out of [live, ...seen]) {
    assert.equal(out.input, undefined);
    assert.equal(out.note, 'Reviewing this task because its Working status had not been independently checked for four hours');
    assert.doesNotMatch(JSON.stringify(out), /task_get|check_at|open-task status review/);
  }
});

test('the owner\'s own message still reaches the page; app prompts no rule names show as one neutral line', () => {
  assert.deepEqual(runInput('message', 'Hello there'), { input: 'Hello there' });
  assert.deepEqual(runInput('start', 'the brief'), {});
  assert.deepEqual(runInput('review', '[TechTeamUp] Something new the app asks.\n\nLong instructions'), { note: 'Automatic check' });
  const items = buildTimeline([{ role: 'user', content: '[TechTeamUp] Something new the app asks.\n\nLong instructions' }]);
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, 'note');
  assert.equal(items[0].label, 'Automatic check');
});

test('a helper start event is attached only once its session exists; a lost helper session ends the worker', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'P', brief: 'b', start: false });
  const known = new Set(['real_1']);
  const adapter = {
    async session(id) {
      if (known.has(id)) return { id };
      const e = new Error('not found');
      e.status = 404;
      throw e;
    },
    async messages(id) {
      return this.session(id).then(() => []);
    },
  };
  const workers = createWorkers({ db, adapter, log: quiet, claudeDir: '/nonexistent', codexDir: '/nonexistent' });
  const id = getTask(db, 'SC-1').id;
  workers.fromEvent(id, { event: 'subagent.start', child_session_id: 'sa-0-abc', goal: 'g' });
  workers.fromEvent(id, { event: 'subagent.start', child_session_id: 'real_1', goal: 'g' });
  await until(() => workers.list(id).length === 1);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(workers.list(id).map((w) => w.source_id), ['real_1']);
  // A helper row whose session went missing long ago is not running any more.
  workers.attach('SC-1', { kind: 'hermes_subagent', id: 'gone_1', title: 'x' });
  db.prepare("UPDATE workers SET started_at = ? WHERE source_id = 'gone_1'").run(Date.now() - HOUR);
  await workers.refresh(id);
  assert.equal(db.prepare("SELECT status FROM workers WHERE source_id = 'gone_1'").get().status, 'finished');
});

test('Working but never started: due after the grace period even with a summary; any run or worker clears it', async (t) => {
  const { db, tasks } = await fixture(t);
  tasks.update('SC-1', { summary: 'Filed from another task; fix the model setting' });
  age(db, 'SC-1', NEVER_STARTED_MS / 2);
  assert.deepEqual(due(db), []);
  age(db, 'SC-1', NEVER_STARTED_MS + 1);
  assert.equal(findDue(db)[0].code, 'never_started');
  const id = getTask(db, 'SC-1').id;
  db.prepare("INSERT INTO task_runs(run_id,task_id,kind,status,created_at,ended_at) VALUES ('r1',?,'start','completed',?,?)").run(id, Date.now(), Date.now());
  assert.deepEqual(due(db), []);
  db.prepare("DELETE FROM task_runs WHERE run_id = 'r1'").run();
  createWorkers({ db, adapter: {}, log: quiet }).attach('SC-1', { kind: 'claude_code', id: 'x', title: 'Builder' });
  assert.notEqual(findDue(db)[0]?.code, 'never_started');
});

// A sweep that stops at the first review turned away for busy slots and holds the rest back 15
// minutes leaves a task filed but never started behind them with no turn at all.
test('all work on hold: a task its owner let through is still checked, the rest wait', async (t) => {
  const { db, tasks } = await fixture(t, 'Let through');
  await tasks.create({ brand: 'SC', title: 'Held', brief: 'b2', start: false });
  for (const ref of ['SC-1', 'SC-2']) {
    tasks.update(ref, { summary: 'Old summary' });
    age(db, ref, STALE_MS + HOUR);
  }
  const calls = [];
  const stub = { onHold: tasks.onHold, review: async (ref) => (calls.push(ref), 'started') };
  const r = createReview({ db, tasks: stub, log: quiet });
  await tasks.holdOn({ letThrough: ['SC-1'] });
  await r.sweep();
  assert.deepEqual(calls, ['SC-1']);
});

test('a never-started task gets its first turn every sweep, even while reviews are held back for busy slots', async (t) => {
  const { db, tasks } = await fixture(t, 'Reviewed one');
  db.prepare("INSERT INTO task_runs(run_id,task_id,kind,status,created_at,ended_at) VALUES ('r0',?,'start','completed',?,?)").run(getTask(db, 'SC-1').id, Date.now() - 6 * HOUR, Date.now() - 6 * HOUR);
  tasks.update('SC-1', { summary: 'Old summary' });
  age(db, 'SC-1', STALE_MS + HOUR); // overdue first: its review is tried before the new task
  await tasks.create({ brand: 'SC', title: 'Filed for later', brief: 'b2', start: false });
  age(db, 'SC-2', NEVER_STARTED_MS + 1000);
  const calls = [];
  const stub = { onHold: () => false, review: async (ref) => (calls.push(ref), ref === 'SC-1' ? 'busy' : 'started') };
  const r = createReview({ db, tasks: stub, log: quiet });
  await r.sweep();
  assert.deepEqual(calls, ['SC-2', 'SC-1']);
  assert.ok(Number(db.prepare("SELECT value FROM meta WHERE key = 'review_retry_at'").get().value) > Date.now());
  // Held back now: the review waits, but a first turn still goes.
  calls.length = 0;
  await r.sweep();
  assert.deepEqual(calls, ['SC-2']);
});
