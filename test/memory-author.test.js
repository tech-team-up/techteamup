import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.js';
import { getTask } from '../src/db.js';
import { APP_AUTHOR } from '../src/tasks.js';

// The agent's memory must not record the app's own turns as the owner's words. The owner's messages and task briefs carry no author (they are the owner's).

test('the app\'s own turns are labelled as written by TechTeamUp', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop?.());
  const { ref } = await tasks.create({ brand: 'sc', title: 'Check prices', brief: 'Please check prices' });
  assert.equal(adapter.runs[0].author, null, 'the brief is the owner\'s');
  for (const kind of ['nudge', 'review', 'continue', 'worker', 'results', 'resume']) {
    await tasks.startRun(getTask(db, ref), kind, `[TechTeamUp] ${kind}`);
    assert.deepEqual(adapter.runs.at(-1).author, APP_AUTHOR, kind);
  }
});

test('owner messages carry no author', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop?.());
  const { ref } = await tasks.create({ brand: 'sc', title: 'Check prices', brief: 'Please check prices' });
  await tasks.startRun(getTask(db, ref), 'message', 'Yes, go ahead');
  assert.equal(adapter.runs.at(-1).input, 'Yes, go ahead');
  assert.equal(adapter.runs.at(-1).author, null);
});
