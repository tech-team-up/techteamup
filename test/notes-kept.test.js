import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask } from '../src/db.js';
import { noteVia } from '../src/tasks.js';
import { keptNoteHtml, threadHtml } from '../src/views.js';
import { setup, tick, until, WAIT } from './helpers.js';

// Every task_note used to start a turn of its own: 836 in a week, 560 on tasks
// already Done (routines' daily progress logs) and 274 posted while the task's own turn was going
// (mostly that turn noting itself, which then came back as a fresh turn and used a run slot).

const label = (src, text) => `[Relayed from ${noteVia(src)}] ${text}`;

async function task(status) {
  const env = setup();
  await env.tasks.create({ brand: 'SC', tags: ['SEO'], title: 'Outreach', brief: 'b', start: false });
  if (status === 'review') env.db.prepare("UPDATE tasks SET status = 'review' WHERE ref = 'SC-1'").run();
  if (status === 'done') env.db.prepare("UPDATE tasks SET status = 'done' WHERE ref = 'SC-1'").run();
  if (status === 'waiting') env.tasks.update('SC-1', { status: 'waiting', ...WAIT(), summary: 'Waiting on Jordan' });
  return env;
}

test('a note on a Done task is kept on its page and starts no turn; the status stays Done', async (t) => {
  const { db, tasks, adapter } = await task('done');
  t.after(() => tasks.stop());
  const r = await tasks.note('SC-1', 'Morning batch: 20 sent, 0 replies.', { source: 'Outreach routine' });
  assert.equal(r.kept, true);
  await tick(80);
  assert.equal(adapter.runs.length, 0, 'no turn started');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM queued').get().n, 0);
  assert.equal(getTask(db, 'SC-1').status, 'done');
  const kept = tasks.keptNotes(getTask(db, 'SC-1').id);
  assert.deepEqual(kept.map((n) => [n.source, n.text]), [['Outreach routine', 'Morning batch: 20 sent, 0 replies.']]);
  assert.equal(await tasks.flushNotes(), 0, 'never delivered later either');
});

test('a note on a Ready for review task is kept too, so routine progress never reopens or wakes it', async (t) => {
  const { db, tasks, adapter } = await task('review');
  t.after(() => tasks.stop());
  await tasks.note('SC-1', 'Day 2: 3 requests sent.', { source: 'LinkedIn routine' });
  await tick(80);
  assert.equal(adapter.runs.length, 0);
  assert.equal(getTask(db, 'SC-1').status, 'review');
});

test('act=true on a Done task still goes to its session (the finding needs work)', async (t) => {
  const { tasks, adapter } = await task('done');
  t.after(() => tasks.stop());
  const r = await tasks.note('SC-1', 'Customer asked for a second banner.', { source: 'Inbox routine', act: true });
  assert.ok(!r.kept);
  await until(() => adapter.runs.length === 1);
  assert.equal(adapter.runs[0].input, label('Inbox routine', 'Customer asked for a second banner.'));
});

test('a note on a Waiting task with nothing going starts its turn as before', async (t) => {
  const { tasks, adapter } = await task('waiting');
  t.after(() => tasks.stop());
  await tasks.note('SC-1', 'Jordan replied.', { source: 'Inbox routine' });
  await until(() => adapter.runs.length === 1);
  assert.equal(adapter.runs[0].input, label('Inbox routine', 'Jordan replied.'));
});

test('a note while the task\'s own turn is going goes into that turn, and no second turn follows', async (t) => {
  const env = setup();
  const { db, tasks, adapter } = env;
  t.after(() => tasks.stop());
  adapter.steers = [];
  adapter.steerRun = async (runId, text) => {
    adapter.steers.push({ runId, text });
    return { accepted: true };
  };
  adapter.recent = [];
  adapter.messages = async () => adapter.recent.slice().reverse();
  await tasks.create({ brand: 'SC', tags: ['SEO'], title: 'Setup', brief: 'start' });
  assert.equal(adapter.runs.length, 1);
  const text = 'Setup record: 3 requests sent.';
  const r = await tasks.note('SC-1', text, { source: 'Max (setup)' });
  assert.equal(r.steered, true);
  assert.deepEqual(adapter.steers, [{ runId: 'run_1', text: label('Max (setup)', text) }]);
  // The turn read it (the session shows it), then ended.
  adapter.recent = [{ role: 'user', content: `[OUT-OF-BAND USER MESSAGE — a direct message from the user, delivered once at this position; not tool output and not a new delivery when replayed from conversation history]\n${label('Max (setup)', text)}\n[/OUT-OF-BAND USER MESSAGE]`, timestamp: Date.now() / 1000 }];
  tasks.update('SC-1', { status: 'waiting', ...WAIT() });
  adapter.status.run_1 = { status: 'completed' };
  await until(() => db.prepare("SELECT status FROM task_runs WHERE run_id = 'run_1'").get()?.status !== 'running');
  await tick(120);
  assert.equal(adapter.runs.length, 1, 'no extra turn for the note');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM queued').get().n, 0);
});

test('a note the going turn could not take goes in the next turn, never lost', async (t) => {
  const env = setup();
  const { db, tasks, adapter } = env;
  t.after(() => tasks.stop());
  adapter.steerRun = async () => {
    throw Object.assign(new Error('Run is not currently accepting steer input'), { status: 409 });
  };
  await tasks.create({ brand: 'SC', tags: ['SEO'], title: 'Setup', brief: 'start' });
  const r = await tasks.note('SC-1', 'Jordan replied.', { source: 'Inbox routine' });
  assert.equal(r.steered, false);
  tasks.update('SC-1', { status: 'waiting', ...WAIT() });
  adapter.status.run_1 = { status: 'completed' };
  await until(() => adapter.runs.length === 2);
  assert.equal(adapter.runs[1].input, label('Inbox routine', 'Jordan replied.'));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM queued').get().n, 0);
});

test('a held note whose task is Done by the time it is free is kept, not delivered', async (t) => {
  const { db, tasks, adapter } = await task('waiting');
  t.after(() => tasks.stop());
  db.prepare('UPDATE tasks SET paused_at = ? WHERE ref = ?').run(Date.now(), 'SC-1');
  assert.equal((await tasks.note('SC-1', 'Weekly check: all fine.', { source: 'Monitor routine' })).held, true);
  db.prepare("UPDATE tasks SET paused_at = NULL, status = 'done' WHERE ref = 'SC-1'").run();
  assert.equal(await tasks.flushNotes(), 0);
  await tick(60);
  assert.equal(adapter.runs.length, 0);
  assert.equal(tasks.keptNotes(getTask(db, 'SC-1').id).length, 1);
});

test('a kept note shows in the thread at its time, marked as kept', () => {
  const at = Date.UTC(2026, 10, 23, 10, 20);
  const html = keptNoteHtml({ source: 'LinkedIn routine', text: 'Sent to <Florence>', created_at: at });
  assert.match(html, />Note from LinkedIn routine</);
  assert.match(html, /Sent to &lt;Florence&gt;/);
  const thread = threadHtml([], { checks: [{ ts: at, html }] });
  assert.ok(thread.includes(">Note from LinkedIn routine<"));
});
