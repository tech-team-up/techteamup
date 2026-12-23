import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAsk } from '../src/ask.js';
import { createTaskService } from '../src/tasks.js';
import { createApp } from '../src/server.js';
import { getTask, listTasks } from '../src/db.js';
import { dueReason } from '../src/stale.js';
import { canSee } from '../src/people.js';
import { quiet, setup, tick, until } from './helpers.js';

// Sending from the Ask box makes the task there and then; working out where it belongs happens in the
// background, on that same task.
function fixture(t, extra = {}) {
  const c = setup();
  const claimed = [];
  const ask = createAsk({ ...c, baseUrl: 'https://app.test', log: quiet, pollMs: 5, retryMs: 5, claim: (ids, taskId) => claimed.push([ids, taskId]), ...extra });
  t.after(() => (ask.stop(), c.tasks.stop()));
  c.adapter.stopRun = async (id) => ((c.adapter.status[id] = { status: 'cancelled' }), {});
  return { ...c, ask, claimed };
}
const count = (db) => db.prepare('SELECT COUNT(*) n FROM tasks').get().n;
const intakeDone = (c, output) => (c.adapter.status[c.adapter.runs[0].id] = { status: 'completed', output });

test('the task exists as soon as the words are sent, before the intake has even started', (t) => {
  const c = fixture(t);
  const id = c.ask.start('Reprint the banner\nwith the new logo');
  // No await: this is what the page gets back.
  const got = c.ask.get(id);
  assert.deepEqual([got.status, got.ref, got.title], ['running', 'ASK-1', 'Reprint the banner with the new logo']);
  const task = getTask(c.db, 'ASK-1');
  assert.equal(task.request, 'Reprint the banner\nwith the new logo', 'their exact words');
  assert.equal(task.status, 'working');
  assert.equal(c.tasks.currentStep(task.id), 'Finding where this belongs');
  assert.deepEqual(listTasks(c.db, { status: 'working' }).map((x) => x.ref), ['ASK-1'], 'it is in the list at once');
  assert.equal(c.adapter.runs.length, 0);
});

test('filed: the same task takes its workspace, title and brief, starts, and its first link still works', async (t) => {
  const c = fixture(t);
  const id = c.ask.start('Reprint the banner');
  const before = getTask(c.db, 'ASK-1');
  await until(() => c.adapter.runs.length === 1);
  await c.tasks.create({ brand: 'SC', tags: ['Content'], title: 'Banner reprint', brief: 'Reprint it.', ask: id });
  assert.equal(count(c.db), 1, 'not a second task');
  const task = getTask(c.db, 'SC-1');
  assert.equal(task.id, before.id);
  assert.equal(getTask(c.db, 'ask-1').ref, 'SC-1');
  assert.deepEqual([task.title, task.brief, task.request, task.sorting, task.created_at], ['Banner reprint', 'Reprint it.', 'Reprint the banner', null, before.created_at]);
  assert.ok(task.tags.some((x) => x.name === 'Sample Co'));
  await until(() => c.adapter.runs.length === 2);
  assert.equal(c.adapter.runs[1].input, 'Reprint it.');
  assert.equal(c.adapter.runs[1].sessionId, task.session_id);
  intakeDone(c, 'SC-1');
  await until(() => c.ask.get(id).status === 'done');
  assert.deepEqual([c.ask.get(id).ref, c.ask.get(id).joined], ['SC-1', undefined]);
  // The numbers of the workspaces are not used up by asks.
  assert.equal((await c.tasks.create({ brand: 'SYS', title: 'x', start: false })).ref, 'SYS-1');
});

test('words that continue an existing task: no duplicate is left, and the link leads to that task', async (t) => {
  const c = fixture(t);
  const old = await c.tasks.create({ brand: 'SC', title: 'Banner reprint', brief: 'b', start: false });
  c.db.prepare('UPDATE tasks SET created_at = created_at - 5000 WHERE ref = ?').run(old.ref);
  const id = c.ask.start('The banner needs the new logo too');
  await until(() => c.adapter.runs.length === 1);
  const heldId = getTask(c.db, 'ASK-1').id;
  const moves = [];
  c.tasks.hub.on(`task:${heldId}`, (m) => m.type === 'moved' && moves.push(m));
  // The owner opened the new task and wrote on it, with a file, while it was being filed.
  await c.tasks.message('ASK-1', 'Matt finish please');
  c.db.prepare("INSERT INTO files (id, path, name, mime, kind, source, task_id, created_at) VALUES ('f1', '/x/f1', 'logo.png', 'image/png', 'image', 'upload', ?, 1)").run(heldId);
  assert.equal(c.adapter.runs.length, 1, 'nothing starts on it before it is filed');

  await c.tasks.message(old.ref, 'The banner needs the new logo too', { via: 'Ask box' });
  c.tasks.linkAskMessage(id, old.ref);
  assert.equal(count(c.db), 1);
  assert.equal(getTask(c.db, 'ASK-1').ref, old.ref);
  assert.deepEqual([c.ask.get(id).ref, c.ask.get(id).title, c.ask.get(id).joined], [old.ref, 'Banner reprint', true]);
  assert.deepEqual(moves.map((m) => [m.ref, m.other]), [[old.ref, true]], 'a page open on it is sent to the task');
  assert.equal(c.db.prepare("SELECT task_id FROM files WHERE id = 'f1'").get().task_id, getTask(c.db, old.ref).id);
  // What was written on it reaches the task's session.
  await until(() => c.adapter.runs.length === 2);
  const first = c.adapter.runs[1];
  c.adapter.status[first.id] = { status: 'completed', output: 'ok' };
  await until(() => c.adapter.runs.some((r) => /Matt finish please/.test(String(r.input))));
});

test('an intake that forgets to name the ask leaves no duplicate either', async (t) => {
  const c = fixture(t);
  const id = c.ask.start('Book the van');
  await until(() => c.adapter.runs.length === 1);
  const made = await c.tasks.create({ brand: 'SC', title: 'Van booking', brief: 'b', start: false });
  intakeDone(c, made.ref);
  await until(() => c.ask.get(id).status === 'done');
  assert.equal(count(c.db), 1);
  assert.equal(getTask(c.db, 'ASK-1').ref, made.ref);
  assert.equal(getTask(c.db, made.ref).request, 'Book the van');
});

test('the intake fails, answers instead of filing, or nothing can file it: the words are a task every time', async (t) => {
  for (const [end, why] of [[{ status: 'failed', error: 'boom' }, 'failed'], [{ status: 'completed', output: 'It is Tuesday.' }, 'answered']]) {
    const c = fixture(t);
    const id = c.ask.start('What day is it?');
    await until(() => c.adapter.runs.length === 1);
    c.adapter.status[c.adapter.runs[0].id] = end;
    await until(() => c.ask.get(id).status === 'done');
    assert.equal(count(c.db), 1, why);
    const task = getTask(c.db, 'ASK-1');
    assert.deepEqual([task.ref, task.request, task.sorting, c.ask.get(id).answer], ['SYS-1', 'What day is it?', null, null], why);
    await until(() => c.adapter.runs.length === 2);
    assert.match(c.adapter.runs[1].input, /What day is it\?/, 'and its work starts');
  }
  const c = fixture(t);
  const ask = createAsk({ ...c, tasks: { ...c.tasks, fileAsk: async () => { throw new Error('disk full'); } }, baseUrl: 'https://app.test', log: quiet, pollMs: 5 });
  t.after(() => ask.stop());
  const id = ask.start('Keep this');
  await until(() => c.adapter.runs.length === 1);
  c.adapter.status[c.adapter.runs[0].id] = { status: 'failed', error: 'boom' };
  await until(() => ask.get(id).status === 'done');
  const task = getTask(c.db, ask.get(id).ref);
  assert.deepEqual([task.status, task.request, task.sorting], ['needs_you', 'Keep this', null]);
});

test('files: on the task at once, and its first run gets them once it is filed', async (t) => {
  const c = fixture(t, { attachments: async () => ({ text: '[Attached files]\n- a.png', images: [] }) });
  const id = c.ask.start('Use this photo', { files: ['f1'] });
  const held = getTask(c.db, 'ASK-1');
  assert.deepEqual(c.claimed, [[['f1'], held.id]]);
  await until(() => c.adapter.runs.length === 1);
  await c.tasks.create({ brand: 'SC', title: 'Photo', brief: 'Use it.', start: false, ask: id });
  intakeDone(c, 'SC-1');
  await until(() => c.adapter.runs.length === 2);
  assert.match(c.adapter.runs[1].input, /Use it\.[\s\S]*a\.png/);
  assert.equal(count(c.db), 1);
});

test('nothing works on it while it is being filed: no review, no restart start, no tool, not in the agent\'s list', async (t) => {
  const c = fixture(t);
  c.ask.start('Reprint the banner');
  await until(() => c.adapter.runs.length === 1);
  const task = getTask(c.db, 'ASK-1');
  assert.equal(dueReason(c.db, { ...task, created_at: 1, updated_at: 1 }, Date.now()), null);
  // The app restarts: the task is still only being filed.
  const again = createTaskService({ db: c.db, adapter: c.adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 5 });
  t.after(() => again.stop());
  again.resume();
  await tick(60);
  assert.equal(c.adapter.runs.length, 1);
  assert.equal(c.adapter.sessions.length, 1, 'only the intake\'s session');

  const server = createApp({ db: c.db, tasks: c.tasks, adapter: c.adapter, ask: c.ask, mcpToken: 'secret', log: quiet }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => (server.closeAllConnections(), server.close()));
  const tool = async (name, args) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer secret' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    return (await r.json()).result;
  };
  assert.deepEqual(JSON.parse((await tool('task_list', { query: 'banner' })).content[0].text), [], 'or the intake would find the words themselves as an existing task');
  const refused = await tool('task_message', { ref: 'ASK-1', text: 'hi', via: 'Telegram' });
  assert.ok(refused.isError);
  assert.match(refused.content[0].text, /still being filed/);
});

test('written on or paused while it is being filed: kept, and honoured once it is filed', async (t) => {
  const c = fixture(t);
  const id = c.ask.start('Reprint the banner');
  await until(() => c.adapter.runs.length === 1);
  await c.tasks.pause('ASK-1', {});
  await c.tasks.create({ brand: 'SC', title: 'Banner', brief: 'Reprint it.', ask: id });
  await tick(60);
  assert.equal(c.adapter.runs.length, 1, 'paused: filed, not started');
  await c.tasks.resumeTask('ASK-1');
  await until(() => c.adapter.runs.length === 2);
  assert.equal(c.adapter.runs[1].input, 'Reprint it.');
});

test('cancel takes the task away and frees its files; the same send twice is one ask', async (t) => {
  const c = fixture(t);
  const id = c.ask.start('Typo', { id: 'page-made-id-0001' });
  assert.equal(c.ask.start('Typo', { id: 'page-made-id-0001' }), id);
  assert.equal(count(c.db), 1);
  c.db.prepare("INSERT INTO files (id, path, name, mime, kind, source, task_id, created_at) VALUES ('f1', '/x/f1', 'a.png', 'image/png', 'image', 'upload', ?, 1)").run(getTask(c.db, 'ASK-1').id);
  await until(() => c.adapter.runs.length === 1);
  assert.equal((await c.ask.cancel(id)).status, 'cancelled');
  assert.equal(count(c.db), 0);
  assert.equal(c.db.prepare("SELECT task_id FROM files WHERE id = 'f1'").get().task_id, null);
});

test('a member sees another person\'s new task only once it is filed where they can see it', async (t) => {
  const c = fixture(t);
  c.db.prepare("INSERT INTO users (id, email, pass_hash, role, created_at) VALUES (50, 'sam@example.com', 'x', 'member', 1)").run();
  c.db.prepare("INSERT INTO access (user_id, kind, value) SELECT 50, 'workspace', id FROM brands WHERE key IN ('SYS', 'SC')").run();
  const sam = { id: 50, role: 'member' };
  const id = c.ask.start('Something private');
  assert.equal(canSee(c.db, sam, getTask(c.db, 'ASK-1')), false);
  await c.tasks.create({ brand: 'SC', title: 'Banner', brief: 'b', start: false, ask: id });
  assert.equal(canSee(c.db, sam, getTask(c.db, 'SC-1')), true);
});
