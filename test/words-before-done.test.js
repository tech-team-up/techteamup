// Words a person typed are never dropped: still waiting when the task is approved or marked as done, they win.
// The task carries on as Working with them, and the person is told. A routine's note still gives way.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { createTaskService } from '../src/tasks.js';
import { quiet, setup, tick, until } from './helpers.js';

const WORDS = 'In fact, hold the work until tomorrow';

// A task ready for review, with nothing able to start: a message on it waits, as it does for a free slot.
async function inReview(t, { status = 'review' } = {}) {
  const s = setup();
  t.after(() => s.tasks.stop());
  const real = s.adapter.startRun;
  let open;
  const gate = new Promise((r) => (open = r));
  const { ref } = await s.tasks.create({ brand: 'SC', title: 'Hold the side work', brief: 'b', start: false });
  await s.tasks.settled(ref);
  if (status === 'review') s.tasks.update(ref, { status: 'review', result: 'It is held', purpose: 'Held', summary: 'Held', next_step: 'nothing' });
  if (status === 'needs_you') s.tasks.update(ref, { status: 'needs_you', needs: 'Hold it?', options: ['Yes', 'No'] });
  assert.equal(getTask(s.db, ref).status, status);
  // The agent is full until let(): every start waits, and can be called off, before it is on its way.
  s.adapter.startRun = async (o) => {
    await Promise.race([gate, new Promise((_, no) => o.signal?.addEventListener('abort', () => no(o.signal.reason), { once: true }))]);
    return real.call(s.adapter, o);
  };
  return { ...s, ref, go: () => open(), id: getTask(s.db, ref).id, queue: () => s.db.prepare('SELECT text, note FROM queued WHERE task_id = ? ORDER BY id').all(getTask(s.db, ref).id) };
}
// The turn that only stops the work (Pause, Delete) ends, so what comes after it can go.
async function stopTurnEnds(s) {
  await until(() => s.db.prepare("SELECT 1 FROM task_runs WHERE kind = 'pause'").get());
  for (const r of s.db.prepare("SELECT run_id FROM task_runs WHERE kind = 'pause'").all()) s.adapter.status[r.run_id] = { status: 'completed' };
}
const aside = (s, text = WORDS) => s.tasks.message(s.ref, text, { via: 'Ask box', aside: true });

test('a message waiting on a task in review wins over Approve: Working, and the agent gets it', async (t) => {
  const s = await inReview(t);
  const sent = await aside(s);
  assert.equal(sent.queued, true);
  assert.equal(getTask(s.db, s.ref).status, 'review', 'the card stayed up');
  const r = s.tasks.approve(s.ref);
  assert.equal(r.status, 'working');
  assert.match(r.words_first, /not closed.*message/i);
  await tick(50);
  assert.equal(s.queue().length, 1, 'still there while it waits');
  s.go();
  await until(() => s.adapter.runs.length === 1);
  const input = String(s.adapter.runs[0].input);
  assert.ok(input.includes(WORDS));
  assert.doesNotMatch(input, /the card stays open/, 'the card it was written beside is gone');
  assert.match(input, /pressed Approve/, 'and the agent is told what was pressed after it');
  await until(() => s.queue().length === 0);
  assert.equal(getTask(s.db, s.ref).status, 'working');
  assert.equal(s.adapter.runs.length, 1);
});

test('two messages waiting both go, in order, in one turn', async (t) => {
  const s = await inReview(t);
  await aside(s, 'If it gets low, hold again');
  await aside(s);
  s.tasks.approve(s.ref);
  s.go();
  await until(() => s.adapter.runs.length === 1);
  const input = String(s.adapter.runs[0].input);
  assert.ok(input.indexOf('If it gets low') >= 0 && input.indexOf('If it gets low') < input.indexOf(WORDS));
});

test('a routine’s note waiting on its own still gives way to Approve, and starts nothing later', async (t) => {
  const s = await inReview(t);
  await s.tasks.note(s.ref, 'Two sign-ups today', { source: 'Daily check', act: true });
  const r = s.tasks.approve(s.ref);
  assert.equal(r.status, 'done');
  assert.equal(r.words_first, undefined);
  await until(() => s.queue().length === 0);
  s.go();
  await tick(100);
  assert.equal(s.adapter.runs.length, 0);
  assert.equal(getTask(s.db, s.ref).status, 'done');
});

test('a note and a message waiting together: the message wins and the note goes with it', async (t) => {
  const s = await inReview(t);
  await s.tasks.note(s.ref, 'Two sign-ups today', { source: 'Daily check', act: true });
  await aside(s);
  assert.equal(s.tasks.approve(s.ref).status, 'working');
  s.go();
  await until(() => s.adapter.runs.length === 1);
  assert.match(String(s.adapter.runs[0].input), /Two sign-ups today[\s\S]*hold the work until tomorrow/);
});

test('a later note on a Done task never takes an earlier one with it', async (t) => {
  const s = await inReview(t);
  s.tasks.approve(s.ref);
  await s.tasks.note(s.ref, 'First car', { source: 'New cars', act: true });
  await s.tasks.note(s.ref, 'Second car', { source: 'New cars', act: true });
  s.go();
  await until(() => s.adapter.runs.length >= 1);
  await tick(50);
  assert.match(s.adapter.runs.map((r) => String(r.input)).join('\n'), /First car[\s\S]*Second car/);
});

test('Mark as done: the same, from review, from a question and from a paused task', async (t) => {
  for (const status of ['review', 'needs_you']) {
    const s = await inReview(t, { status });
    await aside(s);
    assert.equal(s.tasks.finish(s.ref), null, 'nothing was finished, so there is nothing to undo');
    assert.equal(getTask(s.db, s.ref).status, 'working');
    assert.equal(getTask(s.db, s.ref).needs, '');
    s.go();
    await until(() => s.adapter.runs.length === 1);
    assert.match(String(s.adapter.runs[0].input), /hold the work until tomorrow[\s\S]*pressed Mark as done/);
  }
  const s = await inReview(t);
  await aside(s);
  s.tasks.pause(s.ref, {});
  await tick(20);
  assert.equal(s.queue().length, 1);
  assert.equal(s.tasks.finish(s.ref), null);
  s.go();
  await stopTurnEnds(s);
  await until(() => s.adapter.runs.some((r) => String(r.input).includes(WORDS)));
  assert.equal(getTask(s.db, s.ref).paused_at, null);
});

test('Drop it on a held task with a message unread: both go to the agent, nothing is dropped', async (t) => {
  const s = await inReview(t, { status: 'working' });
  await s.tasks.message(s.ref, WORDS);
  s.tasks.pause(s.ref, {});
  s.go();
  await stopTurnEnds(s);
  await s.tasks.wakeHolds(Date.now() + 8 * 86400_000);
  assert.equal(getTask(s.db, s.ref).status, 'needs_you');
  const r = await s.tasks.message(s.ref, 'Drop it');
  assert.equal(r.closed, undefined);
  await until(() => s.adapter.runs.some((x) => String(x.input).includes(WORDS) && String(x.input).includes('Drop it')));
});

test('snoozed, deleted and put back: the message is still there and goes', async (t) => {
  const s = await inReview(t);
  await aside(s);
  s.tasks.snooze(s.ref);
  assert.equal(s.queue().length, 1);
  assert.equal(s.tasks.approve(s.ref).status, 'working');
  assert.equal(getTask(s.db, s.ref).snoozed_until, null);
  s.go();
  await until(() => s.adapter.runs.length === 1);

  const d = await inReview(t);
  await aside(d);
  d.tasks.remove(d.ref);
  await tick(30);
  assert.equal(d.queue().length, 1, 'kept with the deleted task');
  d.go();
  await stopTurnEnds(d);
  await d.tasks.restore(d.ref);
  await until(() => d.adapter.runs.some((r) => String(r.input).includes(WORDS)));
});

test('an app restart with a message waiting, then Approve: it still wins', async (t) => {
  const s = await inReview(t);
  await aside(s);
  s.tasks.stop();
  await tick(30);
  assert.equal(s.queue().length, 1);
  const tasks = createTaskService({ db: s.db, adapter: s.adapter, telegram: s.telegram, appBaseUrl: 'https://app.test', log: quiet, pollMs: 15 });
  t.after(() => tasks.stop());
  await tasks.resume();
  await tick(20);
  assert.equal(getTask(s.db, s.ref).status, 'review');
  assert.equal(tasks.approve(s.ref).status, 'working');
  s.go();
  await until(() => s.adapter.runs.length === 1);
  assert.ok(String(s.adapter.runs[0].input).includes(WORDS));
});

test('handed to a person while a message waits: it is kept on the task for them', async (t) => {
  const s = await inReview(t);
  const sam = s.db.prepare("INSERT INTO users (name, email, pass_hash, role, created_at) VALUES ('Sam', 'sam@a.test', 'x', 'member', 1)").run().lastInsertRowid;
  await aside(s);
  s.tasks.assign(s.ref, { worker: `user:${sam}` });
  s.go();
  await until(() => s.queue().length === 0);
  assert.ok(s.db.prepare('SELECT text FROM task_messages WHERE task_id = ?').all(s.id).some((m) => m.text === WORDS));
});

test('the Approve button answers with what happened, and offers no Undo', async (t) => {
  const s = await inReview(t);
  const app = createApp({ db: s.db, tasks: s.tasks, adapter: s.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const x = app.listen(0, '127.0.0.1', () => r(x));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body) => (await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) })).json();
  await aside(s);
  const d = await post(`/t/${s.ref}/approve`, {});
  assert.equal(d.status, 'working');
  assert.equal(d.said.text, d.words_first);
  assert.equal(d.said.undo, undefined);
  s.tasks.update(s.ref, { status: 'review', result: 'x', purpose: 'y', next_step: 'nothing' });
  const m = await post('/manage', { m: `task:${s.ref}`, do: 'done' });
  assert.match(m.text, /not.*done.*message/i);
  assert.equal(m.undo, undefined);
});
