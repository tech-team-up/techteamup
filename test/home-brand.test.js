import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask } from '../src/db.js';
import { createApp } from '../src/server.js';
import { HOME_BRAND_RULE, runInstructions } from '../src/tasks.js';
import { quiet, setup } from './helpers.js';

// Assistants tried to take a task's home brand off when the work turned out to
// belong to another brand, and the refusal only said "it stays", so they resent it or gave up
// with the task left in the home brand's Other. The refusal must say what to do instead.
test('removing the home brand is refused with how to move the task, and nothing in the update lands', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', tags: ['SEO'], title: 'T', brief: 'b', start: false });
  tasks.update('SC-1', { summary: 'before' });
  const before = getTask(db, 'SC-1');
  let msg = '';
  try {
    tasks.update('SC-1', { summary: 'after', add_tags: ['HC'], remove_tags: ['Sample Co'], project: 'Shop' });
  } catch (e) { msg = e.message; }
  assert.match(msg, /Sample Co is this task's home brand/);
  assert.match(msg, /add_tags/);
  assert.match(msg, /project/);
  assert.match(msg, /projects_list/);
  assert.match(msg, /Nothing in this update was applied/);
  assert.match(msg, /without Sample Co in remove_tags/);
  const after = getTask(db, 'SC-1');
  assert.equal(after.summary, 'before');
  assert.equal(after.project?.name, before.project?.name); // the project move did not land either
  assert.deepEqual(after.tags.map((x) => x.name), before.tags.map((x) => x.name));
  // Following the instruction works: the other brand added, the task moved to its project.
  const ok = tasks.update('SC-1', { summary: 'after', add_tags: ['HC'], project: 'Shop' });
  assert.deepEqual(ok.tags.slice(0, 2), ['Sample Co', 'Harbour Coffee']);
  assert.equal(ok.project, 'Shop');
  // Same refusal inside a question set (nothing created).
  assert.throws(() => tasks.update('SC-1', { status: 'needs_you', needs: 'x', remove_tags: 'sample co', questions: [{ question: 'q?', options: ['a', 'b'] }] }), /without Sample Co in remove_tags/);
  assert.equal(getTask(db, 'SC-1').status, before.status);
});

test('the run instructions and the remove_tags description carry the same home-brand rule', async (t) => {
  assert.match(HOME_BRAND_RULE, /add_tags/);
  assert.match(HOME_BRAND_RULE, /project/);
  assert.ok(runInstructions({ ref: 'SC-1', title: 't', url: 'u' }, 'https://x').includes(HOME_BRAND_RULE));
  const ctx = setup();
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => { ctx.tasks.stop(); server.closeAllConnections(); server.close(); });
  const res = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer secret' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  const update = (await res.json()).result.tools.find((x) => x.name === 'task_update');
  assert.ok(update.inputSchema.properties.remove_tags.description.includes(HOME_BRAND_RULE));
});
