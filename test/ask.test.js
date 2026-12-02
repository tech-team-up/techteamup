import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAsk, findFiledRef } from '../src/ask.js';
import { getTask } from '../src/db.js';
import { quiet, setup, until } from './helpers.js';

test('Ask: real work opens the task it became; a quick question is answered', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const ask = createAsk({ db, adapter, baseUrl: 'https://app.test', log: quiet, pollMs: 5 });

  const id = ask.start('Get us listed on the Acme trade directory');
  await until(() => adapter.runs.length === 1);
  assert.match(adapter.runs[0].instructions, /task_create/);
  await tasks.create({ brand: 'SC', project: 'Content', title: 'Listing', brief: 'b', start: false });
  adapter.status[adapter.runs[0].id] = { status: 'completed', output: 'SC-1' };
  await until(() => ask.get(id).status === 'done');
  assert.equal(ask.get(id).ref, 'SC-1');
  assert.equal(ask.get(id).title, 'Listing');
  assert.equal(getTask(db, 'SC-1').request, 'Get us listed on the Acme trade directory');

  const id2 = ask.start('What day is it?');
  await until(() => adapter.runs.length === 2);
  adapter.status[adapter.runs[1].id] = { status: 'completed', output: 'Tuesday. Nothing like SC-1 was filed.' };
  await until(() => ask.get(id2).status === 'done');
  // SC-1 existed before this ask started, so it is not treated as filed by it.
  assert.equal(findFiledRef(db, 'SC-1', Date.now() + 5000), null);
});
