import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask } from '../src/db.js';
import { isRoutineSource, noteVia } from '../src/tasks.js';
import { setup, WAIT } from './helpers.js';

// The inbox routine relayed an email onto a task with questions open, and the app took it as
// the owner's answer to question 1. A routine's finding is a note: never an answer, never a resume.

const QS = [
  { question: 'CJ tax form: done?', options: ['Done', 'Skip'] },
  { question: 'Cloudways form: done?', options: ['Done', 'Skip'] },
];

async function asked() {
  const env = setup();
  await env.tasks.create({ brand: 'SC', tags: ['SEO'], title: 'Affiliate joins', brief: 'b', start: false });
  env.tasks.update('SC-1', { status: 'needs_you', needs: 'Two steps', questions: QS, summary: 's' });
  return env;
}
const queued = (db) => db.prepare('SELECT text FROM queued ORDER BY id').all().map((r) => r.text);

test('notes: a note while questions are open answers nothing and is held; it goes to the session once they finish', async (t) => {
  const { db, tasks } = await asked();
  t.after(() => tasks.stop());
  const r = await tasks.note('SC-1', 'TalentLMS replied: needs a signed agreement.', { source: 'Inbox routine' });
  assert.equal(r.held, true);
  let task = tasks.publicTask(getTask(db, 'SC-1'));
  assert.equal(task.status, 'needs_you');
  assert.equal(task.questions.position, 1);
  assert.equal(task.questions.items[0].answer, null);
  assert.equal(await tasks.flushNotes(), 0); // still open: stays held
  await tasks.message('SC-1', 'Done');
  await tasks.message('SC-1', 'Skip');
  task = tasks.publicTask(getTask(db, 'SC-1'));
  assert.equal(task.questions.items[0].answer, 'Done');
  assert.equal(task.questions.items[1].answer, 'Skip');
  assert.equal(await tasks.flushNotes(), 1);
  assert.ok(queued(db).some((x) => x.startsWith(`[Relayed from ${noteVia('Inbox routine')}] TalentLMS replied`)));
  assert.equal(await tasks.flushNotes(), 0); // delivered once only
});

test('notes: task_message from a routine source is taken as a note, so it cannot answer a question', async (t) => {
  const { db, tasks } = await asked();
  t.after(() => tasks.stop());
  assert.equal(isRoutineSource('Inbox routine'), true);
  assert.equal(isRoutineSource('Finance inbox sweep'), true);
  assert.equal(isRoutineSource('Telegram'), false);
  assert.equal(isRoutineSource('Big picture chat'), false);
  // The MCP wiring is checked directly: the same routing the tool uses.
  const via = 'Inbox routine';
  const r = isRoutineSource(via) ? await tasks.note('SC-1', 'x', { source: via }) : await tasks.message('SC-1', 'x', { via });
  assert.equal(r.held, true);
  assert.equal(tasks.publicTask(getTask(db, 'SC-1')).questions.items[0].answer, null);
});

test('notes: a note never lifts a pause, and is delivered after the resume', async (t) => {
  const env = setup();
  const { db, tasks } = env;
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', tags: ['SEO'], title: 'Paused job', brief: 'b', start: false });
  db.prepare('UPDATE tasks SET paused_at = ? WHERE ref = ?').run(Date.now(), 'SC-1'); // paused (the pause machinery has its own tests)
  const r = await tasks.note('SC-1', 'New email arrived.', { source: 'Inbox routine' });
  assert.equal(r.held, true);
  assert.ok(getTask(db, 'SC-1').paused_at, 'still paused');
  assert.equal(await tasks.flushNotes(), 0);
  db.prepare('UPDATE tasks SET paused_at = NULL WHERE ref = ?').run('SC-1'); // resumed
  assert.equal(await tasks.flushNotes(), 1);
});

test('notes: on a task with no questions and no pause the note goes straight in, status unchanged', async (t) => {
  const env = setup();
  const { db, tasks, adapter } = env;
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', tags: ['SEO'], title: 'Waiting job', brief: 'b', start: false });
  tasks.update('SC-1', { status: 'waiting', ...WAIT(), summary: 'Waiting on Gary', check_at: new Date(Date.now() + 86400e3).toISOString() });
  const r = await tasks.note('SC-1', 'Gary replied.', { source: 'Inbox routine' });
  assert.equal(r.held, false);
  // It goes to the session as a labelled note (a run reads it; the session then sets the status itself).
  const label = `[Relayed from ${noteVia('Inbox routine')}] Gary replied.`;
  assert.ok(adapter.runs.some((x) => String(x.input).startsWith(label)) || queued(db).some((x) => x.startsWith(label)));
  await assert.rejects(() => tasks.note('SC-1', 'x', {}), /source is required/);
});
