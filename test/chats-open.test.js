// Opening a chat never waits on a busy agent. The Chats page used to draw nothing until the agent had
// sent the chat's whole history (14 s on a busy morning), and each row's dot read every task its chat covers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { chatsList } from '../src/chatcards.js';
import { getTask } from '../src/db.js';
import { projectSet } from '../src/projects.js';
import { quiet, setup, until } from './helpers.js';

async function serve(t) {
  const ctx = setup();
  // The agent can be held: a history asked for meanwhile comes once it is let go.
  let gate = null;
  let free = () => {};
  const asked = [];
  const messages = ctx.adapter.messages;
  ctx.adapter.messages = async (sid, ...a) => {
    asked.push(sid);
    if (gate) await gate;
    return messages(sid, ...a);
  };
  const hold = () => {
    gate = new Promise((r) => (free = r));
  };
  const release = () => {
    gate = null;
    free();
  };
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    release();
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  return { ...ctx, asked, hold, release, base: `http://127.0.0.1:${server.address().port}` };
}
const said = (text) => [
  { role: 'user', content: 'What did it cost?', timestamp: Date.now() / 1000 - 60 },
  { role: 'assistant', content: text, timestamp: Date.now() / 1000 - 50 },
];

test('a chat whose history is not held opens at once while the agent is busy, says so, and gets it after', async (t) => {
  const { base, tasks, adapter, hold, release } = await serve(t);
  const chat = await tasks.ensureChat(null);
  adapter.messagesBySession[chat.session_id] = said('It cost four pounds');
  hold();
  const t0 = Date.now();
  const page = await (await fetch(`${base}/chats/group`)).text();
  assert.ok(Date.now() - t0 < 3000, `opened in ${Date.now() - t0} ms while the agent was held`);
  assert.match(page, /data-ref="CHAT-0" data-reading/);
  assert.match(page, /Getting the conversation…/);
  assert.match(page, /class="row chat-row sel" href="\/chats\/group"/);
  // The page's own ask waits for it, and brings it.
  const partial = fetch(`${base}/t/CHAT-0/partial`).then((r) => r.json());
  release();
  assert.match((await partial).thread, /It cost four pounds/);
  // Held from then on: a busy agent no longer matters, and the page comes whole.
  hold();
  const again = await (await fetch(`${base}/chats/group`)).text();
  assert.match(again, /It cost four pounds/);
  assert.doesNotMatch(again, /data-reading|Getting the conversation/);
});

test("a task's page opens the same way", async (t) => {
  const { base, tasks, adapter, db, hold, release } = await serve(t);
  await tasks.create({ brand: 'HC', title: 'Old job', brief: 'b', start: false });
  db.prepare("UPDATE tasks SET session_id = 'sess-old', status = 'done' WHERE ref = 'HC-1'").run();
  adapter.messagesBySession['sess-old'] = said('Finished last month');
  hold();
  const pane = await (await fetch(`${base}/t/HC-1/pane`)).json();
  assert.match(pane.html, /data-ref="HC-1" data-reading/);
  assert.match(await (await fetch(`${base}/t/HC-1`)).text(), /data-ref="HC-1" data-reading/);
  release();
  assert.match((await (await fetch(`${base}/t/HC-1/partial`)).json()).thread, /Finished last month/);
});

test('an agent that answers with an error quickly still says so, never a page waiting for ever', async (t) => {
  const { base, tasks, adapter } = await serve(t);
  await tasks.ensureChat(null);
  adapter.messages = async () => {
    throw new Error('the history could not be read');
  };
  const page = await (await fetch(`${base}/chats/group`)).text();
  assert.doesNotMatch(page, /data-reading/);
  assert.match(page, /<p class="warn" data-part="err" data-retry>/);
});

test('the chats in the list are read ahead, and once read are not read again until they are used', async (t) => {
  const { base, tasks, adapter, db, asked, hold } = await serve(t);
  const group = await tasks.ensureChat(null);
  adapter.messagesBySession[group.session_id] = said('Kept ready');
  db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(Date.now() - 5000, group.id);
  tasks.broadcast('task'); // any change: what the owner may open next is read soon after
  await until(() => asked.includes(group.session_id));
  await new Promise((r) => setTimeout(r, 100));
  const n = asked.filter((s) => s === group.session_id).length;
  tasks.broadcast('task');
  await new Promise((r) => setTimeout(r, 2200));
  assert.equal(asked.filter((s) => s === group.session_id).length, n, 'nothing new in it, so not read again');
  hold();
  assert.match(await (await fetch(`${base}/chats/group`)).text(), /Kept ready/);
});

test('the chat alone, for moving between chats in place; fetched ahead it is not seen, and never made', async (t) => {
  const { base, tasks, db } = await serve(t);
  projectSet(db, { name: 'Spring Shoot', brand: 'HC', ongoing: true });
  assert.equal((await fetch(`${base}/chats/p/spring-shoot/pane?peek=1`)).status, 204);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM tasks WHERE status = 'chat' AND ref LIKE 'CHAT-%' AND ref != 'CHAT-0'").get().n, 0);
  const d = await (await fetch(`${base}/chats/p/spring-shoot/pane`)).json();
  assert.equal(d.title, 'Spring Shoot · TechTeamUp');
  assert.match(d.html, /^<div class="chat-split">.*data-task-root/s);
  assert.doesNotMatch(d.html, /<html|chats-list/);
  const chat = await tasks.ensureChat(null);
  db.prepare('UPDATE tasks SET seen_at = 5 WHERE id = ?').run(chat.id);
  await fetch(`${base}/chats/group/pane?peek=1`);
  assert.equal(getTask(db, 'CHAT-0').seen_at, 5);
  await fetch(`${base}/chats/group/pane`);
  assert.ok(getTask(db, 'CHAT-0').seen_at > 5);
  assert.equal((await fetch(`${base}/chats/p/nope/pane`)).status, 404);
});

test("the list's dots go by when each chat was last looked at, never by a routine's runs, with one read for them all", async (t) => {
  const { db, tasks } = await serve(t);
  const project = (name) => db.prepare('SELECT * FROM projects WHERE name = ?').get(name);
  for (const name of ['One', 'Two', 'Three']) {
    projectSet(db, { name, brand: 'HC', ongoing: true });
    const chat = await tasks.ensureChat(project(name));
    db.prepare('UPDATE tasks SET created_at = 1000, updated_at = 2000, seen_at = ? WHERE id = ?').run(name === 'Two' ? 9000 : null, chat.id);
    await tasks.create({ brand: 'HC', project: name, title: `${name} job`, brief: 'b', start: false });
  }
  const back = () => Object.fromEntries(chatsList(db).flatMap((r) => r.projects || []).map((p) => [p.name, p.back]));
  db.prepare("UPDATE tasks SET status = 'done' WHERE ref IN ('HC-1', 'HC-2', 'HC-3')").run(); // stamps its own finish time
  db.prepare("UPDATE tasks SET done_at = 5000 WHERE ref IN ('HC-1', 'HC-2', 'HC-3')").run();
  db.prepare("UPDATE tasks SET run_key = 'r:1' WHERE ref = 'HC-3'").run();
  assert.deepEqual(back(), { One: true, Two: false, Three: false }, 'Two was looked at since; Three only had a routine run');
  db.prepare("UPDATE tasks SET status = 'needs_you', needs_at = 9500 WHERE ref = 'HC-2'").run();
  assert.equal(back().Two, true);
  // As many reads for three projects as for thirty, each by index.
  const reads = () => {
    const seen = [];
    const prepare = db.prepare;
    db.prepare = function (sql) {
      if (/done_at/.test(sql)) seen.push(sql);
      return prepare.call(this, sql);
    };
    try {
      chatsList(db);
    } finally {
      db.prepare = prepare;
    }
    return seen;
  };
  const few = reads();
  for (let i = 0; i < 27; i++) {
    projectSet(db, { name: `More ${i}`, brand: 'HC', ongoing: true });
    const c = await tasks.ensureChat(project(`More ${i}`));
    db.prepare('UPDATE tasks SET updated_at = created_at + 1 WHERE id = ?').run(c.id);
  }
  const many = reads();
  assert.equal(many.length, few.length);
  for (const sql of many) {
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(0).map((x) => x.detail).join('\n');
    assert.match(plan, /tasks_done_own \(done_at>/);
    assert.doesNotMatch(plan, /SCAN t\b/);
  }
});
