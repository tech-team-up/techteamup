// A ticket or order number from another system is not a task's ref, but the task about it often has
// the number in its title. The refusal names that task, so nobody concludes there is none; it is
// still a refusal, and it names only tasks the caller may read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { createErrorLog } from '../src/errors.js';
import { agentOfKey, issueAgentKey } from '../src/agentkeys.js';
import { getTask } from '../src/db.js';
import { addAgent, mainAgent, saveAgentAccess, savePerson } from '../src/people.js';
import { issueRunKey } from '../src/runscope.js';
import { createWorkers } from '../src/workers.js';
import * as T from '../src/teams.js';
import { quiet, setup } from './helpers.js';

const KEY = 'mcp-key-for-tests';
const PW = 'correct horse battery staple';

async function rig(t) {
  const ctx = setup();
  const { db, tasks } = ctx;
  await setOwner(db, 'owner@example.test', PW);
  const workers = createWorkers({ db, adapter: ctx.adapter, log: quiet });
  const auth = createAuth({ db, log: quiet, delayMs: 1, bearer: KEY, agentBearer: (k) => agentOfKey(db, k) });
  const app = createApp({ db, tasks, adapter: ctx.adapter, auth, mcpToken: KEY, errors: createErrorLog({ db }), workers, log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const rpc = async (method, params, key = KEY) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return (await res.json()).result;
  };
  const tools = async () => (await rpc('tools/list', {})).tools;
  const call = async (name, args, key = KEY) => {
    const r = await rpc('tools/call', { name, arguments: args }, key);
    const text = r.content[0].text;
    const refused = r.isError ? text : JSON.parse(text).refused;
    return { refused, text };
  };
  const add = async (brand, title, more = {}) => (await tasks.create({ brand, title, brief: 'b', start: false, ...more })).ref;
  const ws = (key) => db.prepare('SELECT id FROM brands WHERE key = ?').get(key).id;
  return { ...ctx, call, tools, add, ws };
}

test('a number that is in one task\'s title: refused, naming that task', async (t) => {
  const c = await rig(t);
  const ref = await c.add('SC', 'Shop feedback TKT-37: longer lead time');
  await c.add('SC', 'Something else', { brief: 'mentions TKT-37 only in the brief' });
  const want = `No task TKT-37. It is in the title of ${ref} (Shop feedback TKT-37: longer lead time): use that ref if it is the task you mean.`;
  assert.equal((await c.call('task_get', { ref: 'TKT-37' })).refused, want);
  assert.match((await c.call('task_get', { ref: ' tkt-37 ' })).refused, new RegExp(`title of ${ref} `), 'in any case');
  // Numbers of any shape, with nothing known about whose they are.
  const order = await c.add('HC', 'Refund for order #100482');
  for (const r of ['100482', '#100482']) assert.match((await c.call('task_get', { ref: r })).refused, new RegExp(`title of ${order} `), r);
});

test('only the whole number counts, and none found keeps the plain words', async (t) => {
  const c = await rig(t);
  await c.add('SC', 'Shop feedback TKT-37: longer lead time');
  await c.add('SC', 'Notes on TKT-3-9, XTKT-3, A-TKT-3 and TKT-3.5');
  await c.add('SC', 'Website refresh');
  for (const r of ['TKT-3', 'KT-37', 'TKT-99', 'Website', '37', 'x', '"37"', 'TKT-37 longer%', 'TKT-\u000037']) assert.equal((await c.call('task_get', { ref: r })).refused, `No task ${r}.`, r);
  const listed = await c.add('SC', 'Close TKT-3/TKT-4 (both done).');
  for (const r of ['TKT-3', 'TKT-4']) assert.match((await c.call('task_get', { ref: r })).refused, new RegExp(`title of ${listed} `), r);
});

test('several: a few are named, newest first, saying there are more', async (t) => {
  const c = await rig(t);
  const refs = [];
  for (let i = 1; i <= 2; i++) refs.push(await c.add('SC', `Part ${i} of TKT-50`));
  const at = (ref, ms) => c.db.prepare('UPDATE tasks SET updated_at = ? WHERE ref = ?').run(ms, ref);
  refs.forEach((r, i) => at(r, 1000 + i));
  assert.equal((await c.call('task_get', { ref: 'TKT-50' })).refused, `No task TKT-50. It is in the titles of ${refs[1]} (Part 2 of TKT-50) and ${refs[0]} (Part 1 of TKT-50): use the ref of the one you mean.`);
  for (let i = 3; i <= 5; i++) refs.push(await c.add('SC', `Part ${i} of TKT-50`));
  refs.forEach((r, i) => at(r, 1000 + i));
  assert.equal((await c.call('task_get', { ref: 'TKT-50' })).refused, `No task TKT-50. It is in the titles of ${refs[4]} (Part 5 of TKT-50), ${refs[3]} (Part 4 of TKT-50), ${refs[2]} (Part 3 of TKT-50) and others: use the ref of the one you mean, or task_list with it as the query for them all.`);
});

test('a write is refused with the same words and lands on nothing', async (t) => {
  const c = await rig(t);
  const ref = await c.add('SC', 'Shop feedback TKT-37: longer lead time');
  const id = getTask(c.db, ref).id;
  const state = () => JSON.stringify([c.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id), c.db.prepare('SELECT COUNT(*) n FROM notes').get(), c.db.prepare('SELECT COUNT(*) n FROM workers').get(), c.adapter.runs.length]);
  const before = state();
  const r = 'TKT-37';
  const calls = [['task_get', {}], ['task_note', { text: 'hello', source: 'x' }], ['task_message', { text: 'hello' }], ['task_update', { summary: 'taken over' }], ['task_update', { estimate_minutes: 5 }], ['task_update', { goal: 'upkeep' }], ['task_update', { priority: 'high' }], ['task_update', { worker: 'owner@example.test' }], ['task_pause', {}], ['task_resume', {}], ['worker_attach', { kind: 'process', id: '123', title: 'x' }]];
  for (const [name, args] of calls) assert.match((await c.call(name, { ref: r, ...args })).refused || '', new RegExp(`^No task TKT-37\\. It is in the title of ${ref} \\(`), `${name} ${JSON.stringify(args)}`);
  assert.equal(state(), before);
});

test('test tasks, deleted tasks and routine runs are not named', async (t) => {
  const c = await rig(t);
  await c.add('SC', 'Test: TKT-60', { test: true });
  const gone = await c.add('SC', 'Old TKT-60');
  c.db.prepare('UPDATE tasks SET deleted_at = 1 WHERE ref = ?').run(gone);
  const run = await c.add('SC', 'Check of TKT-60');
  c.db.prepare("UPDATE tasks SET run_key = 'k' WHERE ref = ?").run(run);
  assert.equal((await c.call('task_get', { ref: 'TKT-60' })).refused, 'No task TKT-60.');
});

test('nobody is told of a task they may not read: a limited agent, a member\'s run, teams on', async (t) => {
  const c = await rig(t);
  const hidden = await c.add('HC', 'Pay dispute TKT-70 ZEBRA');
  await c.add('HC', 'Shared number TKT-71 ZEBRA');
  const seen = await c.add('SC', 'Delivery TKT-71');
  const plain = async (args, key, why) => {
    for (const [name, more] of [['task_get', {}], ['task_note', { text: 'x', source: 'y' }]]) {
      const r = (await c.call(name, { ref: 'TKT-70', ...more, ...args }, key)).refused;
      assert.equal(r, 'No task TKT-70.', `${why}: ${name}`);
      // The same words as for a number nobody has.
      assert.equal((await c.call(name, { ref: 'TKT-79', ...more, ...args }, key)).refused, 'No task TKT-79.');
      const both = (await c.call(name, { ref: 'TKT-71', ...more, ...args }, key)).refused;
      assert.equal(both, `No task TKT-71. It is in the title of ${seen} (Delivery TKT-71): use that ref if it is the task you mean.`, `${why}: ${name}`);
    }
  };
  const bot = addAgent(c.db, { name: 'Robin', kind: 'hermes' });
  saveAgentAccess(c.db, bot.id ?? bot, { limited: true, workspaces: [c.ws('SC')] });
  const botKey = issueAgentKey(c.db, bot.id ?? bot);
  await plain({}, botKey, 'limited agent');
  const kate = Number(await addPerson(c.db, { email: 'kate@example.test', name: 'Kate', role: 'member', password: PW }));
  savePerson(c.db, kate, { access: { workspace: [String(c.ws('SC'))] }, agents: [mainAgent(c.db).id] });
  await plain({ run: issueRunKey(c.db, kate, {}).token }, KEY, 'member run');
  assert.match((await c.call('task_get', { ref: 'TKT-70' })).refused, new RegExp(`title of ${hidden} `), 'the main agent, for the owner, is told');
  T.switchOn(c.db, 1);
  await plain({ run: issueRunKey(c.db, kate, { taskId: getTask(c.db, seen).id }).token }, KEY, 'member run, teams on');
  // The owner's run on a task Kate reads too: only what she may read.
  await plain({ run: issueRunKey(c.db, 1, { taskId: getTask(c.db, seen).id }).token }, KEY, 'owner run on a shared task');
  // The account's key with no person behind it: only what everyone reads.
  await plain({}, KEY, 'no run key');
});

test('the error log: a look-up answered with the task is no error; one that named none is, and so is a write', async (t) => {
  const c = await rig(t);
  await c.add('SC', 'Shop feedback TKT-37: longer lead time');
  await c.add('HC', 'Say "hello" to TKT-38');
  const rows = () => c.db.prepare('SELECT * FROM error_groups ORDER BY id').all();
  for (const ref of ['TKT-37', 'TKT-38']) assert.match((await c.call('task_get', { ref })).refused, /It is in the title of/);
  assert.deepEqual(rows(), [], 'answered');
  for (const ref of ['TKT-99', 'TKT-98']) await c.call('task_get', { ref });
  assert.deepEqual(rows().map((r) => [r.count, /task_get/.test(r.message)]), [[2, true]], 'named none');
  // One entry for the refused writes, whatever the title.
  for (const ref of ['TKT-37', 'TKT-38']) await c.call('task_note', { ref, text: 'x', source: 'y' });
  assert.deepEqual(rows().map((r) => [r.count, r.message.split(':')[0]]), [[2, 'task_get'], [2, 'task_note']]);
  assert.doesNotMatch(JSON.stringify([rows(), c.db.prepare('SELECT * FROM error_events').all()]), /lead time|hello/);
});

test('every tool that takes a ref says a number from another system is not one, and the search it names finds the task', async (t) => {
  const c = await rig(t);
  const ref = await c.add('SC', 'Shop feedback TKT-8: longer lead time');
  const takes = (await c.tools()).filter((x) => x.inputSchema.properties.ref);
  for (const name of ['task_get', 'task_update', 'task_note', 'task_message', 'task_pause', 'task_resume', 'worker_attach', 'worker_update']) assert.ok(takes.some((x) => x.name === name), name);
  for (const x of takes) assert.match(x.inputSchema.properties.ref.description || '', /number from another system \(a ticket, an order\) is not a ref: task_list with that number as query/, x.name);
  assert.deepEqual(JSON.parse((await c.call('task_list', { query: 'TKT-8' })).text).map((x) => x.ref), [ref]);
});
