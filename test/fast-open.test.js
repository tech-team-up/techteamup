import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { createHermes } from '../src/agents/hermes/client.js';
import { getTask } from '../src/db.js';
import { setup, quiet, until } from './helpers.js';

// Moving between tasks used to wait on Hermes re-sending each task's whole history.

// A fake Hermes messages API over `rows`, recording each page asked for.
function fakeAgent(rows) {
  const asked = [];
  const fetchImpl = async (url) => {
    const u = new URL(url);
    const offset = Number(u.searchParams.get('offset'));
    const limit = Number(u.searchParams.get('limit'));
    asked.push(offset);
    const data = rows.slice(offset, offset + limit);
    return new Response(JSON.stringify({ object: 'list', data }), { status: 200 });
  };
  return { asked, adapter: createHermes({ url: 'http://h', key: 'k', fetchImpl, log: quiet }) };
}
const row = (id) => ({ id, role: id % 2 ? 'user' : 'assistant', content: `message ${id}`, timestamp: 1_800_000_000 + id });

test('reading a history again fetches only what is new, from the last row held', async () => {
  const rows = Array.from({ length: 1203 }, (_, i) => row(i + 1));
  const { asked, adapter } = fakeAgent(rows);
  assert.equal((await adapter.messages('s1')).length, 1203);
  assert.deepEqual(asked, [0, 500, 1000]);
  asked.length = 0;
  rows.push(row(1204), row(1205));
  const again = await adapter.messages('s1');
  assert.deepEqual(asked, [1202], 'one page, from the last row held');
  assert.equal(again.length, 1205);
  assert.equal(again[1204].content, 'message 1205');
  // The last row is read again, so a reply still being written comes through whole.
  rows[1204] = { ...rows[1204], content: 'message 1205, finished' };
  asked.length = 0;
  assert.equal((await adapter.messages('s1')).at(-1).content, 'message 1205, finished');
  assert.deepEqual(asked, [1204]);
});

test('a history changed before the last row held is read again whole', async () => {
  const rows = Array.from({ length: 30 }, (_, i) => row(i + 1));
  const { asked, adapter } = fakeAgent(rows);
  await adapter.messages('s1');
  rows.splice(3, 1); // a row removed earlier on: the anchor moves
  asked.length = 0;
  const again = await adapter.messages('s1');
  assert.deepEqual(asked, [29, 0]);
  assert.equal(again.length, 29);
  assert.ok(!again.some((m) => m.id === 4));
});

test('callers asking for the same history at once share one fetch', async () => {
  const rows = Array.from({ length: 10 }, (_, i) => row(i + 1));
  const { asked, adapter } = fakeAgent(rows);
  const [a, b, c] = await Promise.all([adapter.messages('s1'), adapter.messages('s1'), adapter.messages('s1')]);
  assert.deepEqual(asked, [0]);
  assert.equal(a.length, 10);
  assert.deepEqual(a, b);
  assert.deepEqual(b, c);
});

async function serve(t) {
  const ctx = setup();
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  return { ...ctx, base: `http://127.0.0.1:${server.address().port}` };
}

test('a task waiting on the owner opens at once while Hermes is slow, and its page hears the newer history', async (t) => {
  const { base, tasks, adapter, db } = await serve(t);
  await tasks.create({ brand: 'HC', title: 'Needs an answer', brief: 'b', start: false });
  const task = getTask(db, 'HC-1');
  db.prepare("UPDATE tasks SET session_id = 'sess-1', status = 'needs_you' WHERE id = ?").run(task.id);
  adapter.messagesBySession['sess-1'] = [
    { role: 'user', content: 'Task "Needs an answer": b', timestamp: Date.now() / 1000 - 60 },
    { role: 'assistant', content: 'First reply here', timestamp: Date.now() / 1000 - 50 },
  ];
  const pane = () => fetch(`${base}/t/HC-1/pane`, { headers: { Accept: 'application/json' } }).then((r) => r.json());
  assert.match((await pane()).html, /First reply here/);

  // The task changes (e.g. a question answered) and Hermes becomes slow.
  db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(Date.now() + 10, task.id);
  await new Promise((r) => setTimeout(r, 20));
  let release;
  const gate = new Promise((r) => (release = r));
  const messages = adapter.messages;
  adapter.messages = async (sid) => {
    await gate;
    return messages(sid);
  };
  adapter.messagesBySession['sess-1'] = [...adapter.messagesBySession['sess-1'], { role: 'assistant', content: 'Second reply here', timestamp: Date.now() / 1000 }];
  const heard = [];
  tasks.hub.on(`task:${task.id}`, (m) => heard.push(m.type));

  const t0 = Date.now();
  const d = await pane();
  assert.ok(Date.now() - t0 < 1000, `opened in ${Date.now() - t0} ms while Hermes was held`);
  assert.match(d.html, /First reply here/);
  release();
  await until(() => heard.includes('history'));
  assert.match((await pane()).html, /Second reply here/);
});

test('right after a run ends the page waits for the history that includes it, never shows the copy without it', async (t) => {
  const { base, tasks, adapter, db } = await serve(t);
  await tasks.create({ brand: 'HC', title: 'Busy one', brief: 'b' });
  const task = getTask(db, 'HC-1');
  await until(() => tasks.activeRun(task.id) && tasks.liveEvents(task.id)?.startedAt);
  const sid = getTask(db, 'HC-1').session_id;
  adapter.messagesBySession[sid] = [{ role: 'user', content: 'Task "Busy one": b', timestamp: Date.now() / 1000 - 60 }];
  await fetch(`${base}/t/HC-1/partial`);
  adapter.messagesBySession[sid] = [...adapter.messagesBySession[sid], { role: 'assistant', content: 'All done now', timestamp: Date.now() / 1000 }];
  const run = adapter.runs[0];
  db.prepare("UPDATE tasks SET status = 'review' WHERE id = ?").run(task.id);
  adapter.status[run.id] = { status: 'completed' };
  await until(() => !tasks.activeRun(task.id));
  const thread = (await (await fetch(`${base}/t/HC-1/partial`)).json()).thread;
  assert.match(thread, /All done now/);
});
