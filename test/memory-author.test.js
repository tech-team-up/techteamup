import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, until, WAIT, quiet } from './helpers.js';
import { getTask } from '../src/db.js';
import { APP_AUTHOR } from '../src/tasks.js';
import { createAsk } from '../src/ask.js';
import { addPerson, setOwner } from '../src/auth.js';
import { accountOwnerId, mainAgent, memoryAuthor, person } from '../src/people.js';
import { memoryFor } from '../src/teamuse.js';

// The agent's memory files each turn under the person who wrote it (Hermes /v1/runs `author`), so
// one person's words never become facts about another, and the app's own turns are never anyone's.

const PW = 'correct horse battery staple';

async function people(db) {
  await setOwner(db, 'owner@example.test', PW);
  const owner = accountOwnerId(db);
  const priya = await addPerson(db, { email: 'priya@example.test', name: 'Priya', role: 'member', password: PW });
  const kate = await addPerson(db, { email: 'kate@example.test', name: 'Kate', role: 'admin', password: PW });
  return { owner, priya, kate };
}

const finish = async (db, adapter, tasks, ref, runId) => {
  tasks.update(ref, { status: 'waiting', ...WAIT() });
  adapter.status[runId] = { status: 'completed' };
  await until(() => db.prepare('SELECT status FROM task_runs WHERE run_id = ?').get(runId)?.status === 'completed');
};

test('a person is filed by their account id, with their name as the label', async () => {
  const { db } = setup();
  const { priya } = await people(db);
  assert.deepEqual(memoryAuthor(db, priya), { id: String(priya), name: 'Priya', is_bot: false });
  assert.equal(memoryAuthor(db, 99999), null);
  assert.equal(memoryAuthor(db, null), null);
});

test('the app\'s own turns are labelled as written by TechTeamUp', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop?.());
  const { ref } = await tasks.create({ brand: 'sc', title: 'Check prices', brief: 'Please check prices' });
  for (const kind of ['nudge', 'review', 'continue', 'worker', 'results', 'resume']) {
    await tasks.startRun(getTask(db, ref), kind, `[TechTeamUp] ${kind}`);
    assert.deepEqual(adapter.runs.at(-1).author, APP_AUTHOR, kind);
  }
});

test('a task\'s brief is filed under its owner, and the owner\'s messages under the owner', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop?.());
  const { owner } = await people(db);
  const { ref } = await tasks.create({ brand: 'sc', title: 'Check prices', brief: 'Please check prices' });
  assert.deepEqual(adapter.runs[0].author, memoryAuthor(db, owner), 'the brief is the owner\'s');
  await finish(db, adapter, tasks, ref, 'run_1');
  await tasks.message(ref, 'Yes, go ahead', { user: person(db, owner) });
  await until(() => adapter.runs.length === 2);
  assert.equal(adapter.runs[1].input, 'Yes, go ahead');
  assert.deepEqual(adapter.runs[1].author, memoryAuthor(db, owner));
});

test('a member\'s task and words are filed under that member, never the owner', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop?.());
  const { priya } = await people(db);
  const { ref } = await tasks.create({ brand: 'sc', title: 'My report', brief: 'Make my report', owner: 'Priya' });
  assert.equal(getTask(db, ref).owner_id, priya);
  assert.deepEqual(adapter.runs[0].author, memoryAuthor(db, priya));
  await finish(db, adapter, tasks, ref, 'run_1');
  await tasks.message(ref, 'My dog is called Biscuit', { user: person(db, priya) });
  await until(() => adapter.runs.length === 2);
  assert.deepEqual(adapter.runs[1].author, memoryAuthor(db, priya));
  assert.ok(adapter.runs[1].scope, 'still a member run with her access only');
});

test('no workspace access: a conversation opens with the memory of whoever wrote the turn, not whoever owns the task', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop?.());
  const { owner, kate } = await people(db);
  const sid = (ref) => db.prepare('SELECT session_id FROM tasks WHERE ref = ?').get(ref).session_id;
  const mine = await tasks.create({ brand: 'sc', title: 'Mine', brief: 'Plan the stand' });
  const facts = (ref) => memoryFor(db, mainAgent(db), sid(ref)).facts;
  assert.deepEqual(facts(mine.ref).map((f) => [f.id, f.card]), [[String(owner), true]]);
  await finish(db, adapter, tasks, mine.ref, 'run_1');
  await tasks.message(mine.ref, 'Kate: green please', { user: person(db, kate) });
  await until(() => adapter.runs.length === 2);
  assert.deepEqual(facts(mine.ref).map((f) => f.id), [String(kate)]);
  await finish(db, adapter, tasks, mine.ref, 'run_2');
  await tasks.startRun(getTask(db, mine.ref), 'nudge', '[TechTeamUp] nudge');
  assert.deepEqual(facts(mine.ref), [], 'the app\'s own turn is nobody\'s');
});

test('two people\'s waiting words go as one turn each, each under its own writer', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop?.());
  const { owner, kate } = await people(db);
  const { ref } = await tasks.create({ brand: 'sc', title: 'Shared job', brief: 'Plan the stand' });
  // Both written while the first turn is still going: they wait in the queue together.
  await tasks.message(ref, 'Owner: blue walls please', { user: person(db, owner) });
  await tasks.message(ref, 'Kate: I prefer green', { user: person(db, kate) });
  await finish(db, adapter, tasks, ref, 'run_1');
  await until(() => adapter.runs.length === 2);
  assert.equal(adapter.runs[1].input, 'Owner: blue walls please', 'only the first person\'s words in this turn');
  assert.deepEqual(adapter.runs[1].author, memoryAuthor(db, owner));
  await finish(db, adapter, tasks, ref, 'run_2');
  await until(() => adapter.runs.length === 3);
  assert.match(adapter.runs[2].input, /Kate: I prefer green$/);
  assert.doesNotMatch(adapter.runs[2].input, /blue walls/);
  assert.deepEqual(adapter.runs[2].author, memoryAuthor(db, kate));
});

test('a routine\'s note alone is the app\'s words; beside a person\'s message it goes with theirs', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop?.());
  const { owner } = await people(db);
  const { ref } = await tasks.create({ brand: 'sc', title: 'Watch inbox', brief: 'Watch it' });
  await tasks.note(ref, 'A new email arrived', { source: 'Inbox routine' });
  await finish(db, adapter, tasks, ref, 'run_1');
  await until(() => adapter.runs.length === 2);
  assert.deepEqual(adapter.runs[1].author, APP_AUTHOR, 'a note is never filed as a person\'s words');
  await tasks.note(ref, 'Another email arrived', { source: 'Inbox routine' });
  await tasks.message(ref, 'Reply to it please', { user: person(db, owner) });
  await finish(db, adapter, tasks, ref, 'run_2');
  await until(() => adapter.runs.length === 3);
  assert.match(adapter.runs[2].input, /Another email arrived[\s\S]*Reply to it please/);
  assert.deepEqual(adapter.runs[2].author, memoryAuthor(db, owner));
});

test('an Ask is filed under the person who asked (a scheduled one under the owner)', async (t) => {
  const { db, adapter } = setup();
  const { owner, priya } = await people(db);
  const ask = createAsk({ db, adapter, baseUrl: 'https://app.test', log: quiet, pollMs: 5 });
  t.after(() => ask.stop?.());
  ask.start('What is on today?', { userId: priya });
  await until(() => adapter.runs.length === 1);
  assert.deepEqual(adapter.runs[0].author, memoryAuthor(db, priya));
  ask.start('Morning summary');
  await until(() => adapter.runs.length === 2);
  assert.deepEqual(adapter.runs[1].author, memoryAuthor(db, owner));
});
