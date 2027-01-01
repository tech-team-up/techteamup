import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { getTask, listTasks, taskIds } from '../src/db.js';
import { when } from '../src/views.js';
import { quiet, setup, WAIT } from './helpers.js';

// A task asked its owner something at 08:00. All morning other tasks and its own turns left notes and new
// summaries on it, and the card climbed back to the top each time, dated a few minutes ago. The same change
// stamp ordered Waiting (moved by every daily check) and Done (moved by a note on finished work).
const HOUR = 3600_000;

async function app(t) {
  const { db, tasks } = setup();
  const server = await new Promise((r) => {
    const s = createApp({ db, tasks, adapter: null, mcpToken: 'secret', log: quiet }).listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const get = async (p) => (await fetch(`http://127.0.0.1:${server.address().port}${p}`)).text();
  const add = async (title) => (await tasks.create({ brand: 'HC', project: 'Shop', title, brief: 'b', start: false })).ref;
  const at = (ref, set) => db.prepare(`UPDATE tasks SET ${Object.keys(set).map((k) => `${k} = ?`).join(', ')} WHERE ref = ?`).run(...Object.values(set), ref);
  // The refs in one tab, in order, and the time each shows.
  const tab = async (s) => {
    const html = (await get(`/?tab=${s}`)).split(`data-panel="${s}"`)[1].split('</section>')[0];
    return [...html.matchAll(/class="(?:card-link|row)[^>]*data-task="([A-Z]+-\d+)"[\s\S]*?class="(?:card-time"|meta-t"><span class="m-seg"><span)>([^<]+)</g)].map((m) => [m[1], m[2]]);
  };
  return { db, tasks, get, add, at, tab };
}
const near = (shown, ms) => assert.equal(shown, when(ms));

test('a card that needs the owner keeps its place and its time while work goes on beside it', async (t) => {
  const { db, tasks, get, add, at, tab } = await app(t);
  const [old, newer] = [await add('Asked at eight'), await add('Asked at noon')];
  for (const ref of [old, newer]) tasks.update(ref, { status: 'needs_you', needs: 'Which one?', options: ['A', 'B'] });
  const now = Date.now();
  at(old, { needs_at: now - 5 * HOUR, updated_at: now - 5 * HOUR });
  at(newer, { needs_at: now - HOUR, updated_at: now - HOUR });

  tasks.update(old, { summary: 'Still going on the other part.' });
  await tasks.note(old, 'The file is ready.', { source: 'Another task' });
  assert.ok(getTask(db, old).updated_at >= now, 'the note and the summary are changes');

  // While the turn the note started goes on, the card steps aside (test/card-steps-aside.test.js).
  assert.deepEqual((await tab('needs_you')).map((r) => r[0]), [newer]);
  db.prepare("UPDATE task_runs SET status = 'completed'").run();
  const rows = await tab('needs_you');
  assert.deepEqual(rows.map((r) => r[0]), [newer, old]);
  near(rows[1][1], now - 5 * HOUR);
  assert.deepEqual(JSON.parse(await get('/queue')).refs, [newer, old], 'Next goes down the same list');
  // The assistant's own list still puts what changed last first.
  assert.deepEqual(listTasks(db, { status: 'needs_you' }).map((x) => x.ref), [old, newer]);

  // A new question is a new ask: it goes to the top with its own time.
  tasks.update(old, { status: 'needs_you', needs: 'And which colour?', options: ['Red', 'Blue'] });
  const after = await tab('needs_you');
  assert.deepEqual(after.map((r) => r[0]), [old, newer]);
  near(after[0][1], Date.now());
});

test('work for review keeps its place too, and a snooze that ends puts it to the owner again', async (t) => {
  const { tasks, add, at, tab } = await app(t);
  const [a, b] = [await add('First finished'), await add('Second finished')];
  for (const ref of [a, b]) tasks.update(ref, { status: 'review', summary: 's', result: 'Done.', purpose: 'p', next_step: 'nothing' });
  const now = Date.now();
  at(a, { needs_at: now - 5 * HOUR });
  at(b, { needs_at: now - HOUR });
  await tasks.note(a, 'Day 2 is in.', { source: 'A routine' });
  assert.deepEqual((await tab('needs_you')).map((r) => r[0]), [b, a]);
  at(a, { snoozed_until: now - 1 });
  tasks.wakeSnoozed(now);
  const rows = await tab('needs_you');
  assert.equal(rows[0][0], a);
  near(rows[0][1], now);
});

test('a check on a Waiting task and a note on a Done one move neither', async (t) => {
  const { db, tasks, add, at, tab } = await app(t);
  const now = Date.now();
  const [w1, w2, d1, d2] = [await add('Long wait'), await add('New wait'), await add('Finished yesterday'), await add('Finished today')];
  for (const ref of [w1, w2]) tasks.update(ref, { status: 'waiting', ...WAIT(), summary: 'Waiting on Bob' });
  at(w1, { waiting_since: now - 48 * HOUR });
  at(w2, { waiting_since: now - HOUR });
  for (const ref of [d1, d2]) at(ref, { status: 'done' });
  at(d1, { done_at: now - 20 * HOUR });
  at(d2, { done_at: now - HOUR });

  tasks.update(w1, { summary: 'Checked: nothing yet.' });
  await tasks.note(d1, 'Its page is still live.', { source: 'A routine' });
  at(d1, { updated_at: Date.now() + 5 });

  const waiting = await tab('waiting');
  assert.deepEqual(waiting.map((r) => r[0]), [w2, w1]);
  near(waiting[1][1], now - 48 * HOUR);
  const done = await tab('done');
  assert.deepEqual(done.map((r) => r[0]), [d2, d1]);
  near(done[1][1], now - 20 * HOUR);

  // Done is long: its newest are read down their own index, never by sorting every finished task.
  let plan;
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    if (/ORDER BY t\.done_at DESC LIMIT/.test(sql)) plan = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array((sql.match(/\?/g) || []).length).fill(1)).filter((r) => r.parent === 0).map((r) => r.detail).join(' | ');
    return prepare(sql);
  };
  taskIds(db, { status: 'done', listed: true, tags: ['HC'] });
  db.prepare = prepare;
  assert.match(plan, /USING COVERING INDEX tasks_done_at/);
  assert.doesNotMatch(plan, /TEMP B-TREE FOR ORDER BY/);
});
