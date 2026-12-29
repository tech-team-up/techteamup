// Work may serve a goal of any workspace the caller can see: agents gave the goal the work really
// served, were told it was "not an active goal" because it was another workspace's, and settled for a
// vaguer one. A goal out of the caller's sight reads exactly like one that doesn't exist.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { agentOfKey, issueAgentKey } from '../src/agentkeys.js';
import { addAgent, agentById, saveAgentAccess, savePerson } from '../src/people.js';
import { issueRunKey } from '../src/runscope.js';
import { getTask, tagSet } from '../src/db.js';
import { goalSet, goalsOf } from '../src/goals.js';
import { quiet, setup } from './helpers.js';

const MCP = 'mcp-key-for-tests';
const PW = 'correct horse battery staple';

async function world(t) {
  const ctx = setup();
  const { db, tasks, adapter } = ctx;
  const noted = [];
  const auth = createAuth({ db, log: quiet, delayMs: 1, bearer: MCP, agentBearer: (k) => agentOfKey(db, k) });
  const errors = { record: (e) => noted.push(e) };
  const app = createApp({ db, tasks, adapter, auth, mcpToken: MCP, log: quiet, errors });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => (tasks.stop(), server.closeAllConnections(), server.close()));
  const base = `http://127.0.0.1:${server.address().port}`;
  const rpc = async (method, params, key = MCP) => (await (await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${key}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()).result;
  const call = async (name, args, key) => {
    const r = await rpc('tools/call', { name, arguments: args }, key);
    return { isError: !!r.isError, text: r.content[0].text, data: r.isError ? null : JSON.parse(r.content[0].text) };
  };
  await setOwner(db, 'owner@example.test', PW);
  const ws = {};
  for (const name of ['Sales', 'Shops', 'Hidden Works']) {
    tagSet(db, { name, kind: 'brand' });
    ws[name.split(' ')[0]] = db.prepare('SELECT * FROM brands WHERE name = ?').get(name);
  }
  const goal = (b, title, more = {}) => goalSet(db, b, { horizon: 'quarter', title, ...more });
  const g = { group: goal(0, 'Group cash'), sales: goal(ws.Sales.id, '30 sales calls'), shops: goal(ws.Shops.id, 'Shop sales of 24k'), old: goal(ws.Shops.id, 'Open the first shop', { status: 'met' }), hidden: goal(ws.Hidden.id, 'ZEBRA close the depot') };
  return { ...ctx, ws, g, call, rpc, noted, base };
}
const row = (db, ref) => db.prepare('SELECT goal_id, priority, strong, status, summary FROM tasks WHERE ref = ?').get(ref);

test("another workspace's active goal is taken by task_create, task_update and task_type_set", async (t) => {
  const { db, g, ws, call } = await world(t);
  const made = await call('task_create', { brand: 'Sales', title: 'Links for the shop', brief: 'b', start: false, goal: g.shops.id });
  assert.equal(made.isError, false, made.text);
  assert.equal(made.data.goal, 'Shop sales of 24k');
  assert.equal(getTask(db, made.data.ref).goal_id, g.shops.id);
  // With the rest of an update in the same call, by id or by title.
  const loose = (await call('task_create', { brand: 'Sales', title: 'More links', brief: 'b', start: false })).data.ref;
  const u = await call('task_update', { ref: loose, goal: String(g.shops.id), summary: 'Two links won', estimate_minutes: 30, status: 'working' });
  assert.equal(u.isError, false, u.text);
  assert.deepEqual([row(db, loose).goal_id, row(db, loose).summary], [g.shops.id, 'Two links won']);
  assert.equal((await call('task_update', { ref: loose, goal: 'shop SALES of 24k' })).data.goal, 'Shop sales of 24k');
  // Two workspace tags in one call, on create and on update.
  const both = await call('task_create', { brand: 'Sales', tags: ['Shops'], title: 'For both', brief: 'b', start: false, goal: g.shops.id });
  assert.equal(both.data?.goal, 'Shop sales of 24k', both.text);
  const tagged = (await call('task_create', { brand: 'Sales', title: 'Tagged later', brief: 'b', start: false })).data.ref;
  assert.equal((await call('task_update', { ref: tagged, add_tags: ['Shops'], goal: g.shops.id })).data?.goal, 'Shop sales of 24k');
  db.prepare("INSERT INTO task_types (name, cron_job_id, enabled) VALUES ('Link sweep', 'job-links', 1)").run();
  const rt = await call('task_type_set', { cron_job_id: 'job-links', brand: 'Sales', goal: g.shops.id });
  assert.equal(rt.data?.goal, 'Shop sales of 24k', rt.text);
  // It counts as work behind that goal, on its own workspace's page.
  const on = goalsOf(db, ws.Shops.id).find((x) => x.id === g.shops.id);
  assert.deepEqual([on.open_tasks, on.routines], [4, 1]);
});

test('a title several workspaces have: its own workspace first, else a choice by id', async (t) => {
  const { db, ws, g, call } = await world(t);
  const own = goalSet(db, ws.Sales.id, { horizon: 'quarter', title: 'Ten reviews' });
  const theirs = goalSet(db, ws.Shops.id, { horizon: 'quarter', title: 'Ten reviews' });
  goalSet(db, ws.Hidden.id, { horizon: 'quarter', title: 'Shop sales of 24k' });
  const ref = (await call('task_create', { brand: 'Sales', title: 'T', brief: 'b', start: false, goal: 'Ten reviews' })).data.ref;
  assert.equal(row(db, ref).goal_id, own.id);
  assert.notEqual(own.id, theirs.id);
  const r = await call('task_update', { ref, goal: 'Shop sales of 24k' });
  assert.equal(r.isError, true);
  assert.match(r.text, new RegExp(`${g.shops.id} \\(Shops\\).*\\(Hidden Works\\).*Nothing was saved`, 's'));
  assert.equal(row(db, ref).goal_id, own.id);
});

test("a goal that isn't active, or doesn't exist, is refused with what to send instead", async (t) => {
  const { db, g, call, noted } = await world(t);
  const ref = (await call('task_create', { brand: 'Sales', title: 'T', brief: 'b', start: false, goal: g.sales.id })).data.ref;
  const met = await call('task_update', { ref, goal: g.old.id });
  assert.equal(met.isError, true);
  assert.match(met.text, /"Open the first shop" \(Shops\) is met.*Nothing was saved.*30 sales calls/s);
  const none = await call('task_update', { ref, goal: 99999 });
  assert.match(none.text, /goal "99999" is not an active goal.*Nothing was saved.*Group cash.*30 sales calls.*strategy_get.*upkeep/s);
  assert.equal(row(db, ref).goal_id, g.sales.id);
  // The log groups by wording, so it is given none of the names.
  assert.equal(noted.length, 2);
  for (const n of noted) assert.doesNotMatch(n.message, /sales calls|first shop|99999/);
});

test('a refused update leaves the goal, priority and model as they were', async (t) => {
  const { db, g, call } = await world(t);
  const ref = (await call('task_create', { brand: 'Sales', title: 'T', brief: 'b', start: false, goal: g.sales.id })).data.ref;
  const before = row(db, ref);
  const r = await call('task_update', { ref, goal: g.group.id, priority: 'high', status: 'waiting', summary: 'x' });
  assert.equal(r.isError, true);
  assert.deepEqual(row(db, ref), before);
  // A wrong goal stops the rest of the update too, and the priority with it.
  assert.equal((await call('task_update', { ref, goal: 99999, priority: 'high', summary: 'y' })).isError, true);
  assert.deepEqual(row(db, ref), before);
});

test("a goal the caller can't see reads like one that doesn't exist, and is never named on a task they can", async (t) => {
  const { db, ws, g, call, base } = await world(t);
  const a = addAgent(db, { name: 'Sal', kind: 'hermes' });
  saveAgentAccess(db, a.id, { limited: true, workspaces: [ws.Sales.id, ws.Shops.id] });
  db.prepare('INSERT OR REPLACE INTO connections (key, settings, updated_at) VALUES (?, ?, ?)').run(`agent:${agentById(db, a.id).key}`, '{}', Date.now());
  const key = issueAgentKey(db, a.id);
  const kate = await addPerson(db, { email: 'kate@example.test', name: 'Kate', role: 'member', password: PW });
  savePerson(db, kate, { access: { workspace: [String(ws.Sales.id), String(ws.Shops.id)] } });
  const agents = (await call('task_create', { brand: 'Sales', title: 'Agent task', brief: 'b', start: false, worker: 'Sal' })).data.ref;
  const kates = (await call('task_create', { brand: 'Sales', title: "Kate's task", brief: 'b', start: false, owner: 'Kate' })).data.ref;
  const { token } = issueRunKey(db, kate, { taskId: getTask(db, kates).id });
  for (const [who, args, k] of [['limited agent', { ref: agents }, key], ["member's run", { ref: kates, run: token }, MCP]]) {
    const same = (r, x) => r.text.replaceAll(String(x), 'X');
    const none = await call('task_update', { ...args, goal: 99999 }, k);
    const hidden = await call('task_update', { ...args, goal: g.hidden.id }, k);
    assert.equal(hidden.isError, true, `${who} linked a goal out of its sight`);
    assert.equal(same(hidden, `"${g.hidden.id}"`), same(none, '"99999"'), who);
    const title = await call('task_update', { ...args, goal: 'ZEBRA close the depot' }, k);
    assert.equal(same(title, 'ZEBRA close the depot'), same(none, '99999'), who);
    for (const r of [none, hidden]) assert.doesNotMatch(r.text, /ZEBRA|Hidden Works|Group cash/, who);
    // Another workspace they do see is fine.
    assert.equal((await call('task_update', { ...args, goal: g.shops.id }, k)).data?.goal, 'Shop sales of 24k', who);
    // Linked there by somebody who sees both, its name stays out of what they read.
    assert.equal((await call('task_update', { ref: args.ref, goal: g.hidden.id })).data.goal, 'ZEBRA close the depot');
    const got = await call('task_get', args, k);
    assert.equal(got.isError, false, got.text);
    assert.equal(got.data.goal, null, who);
  }
  // Nor in what the task page's own buttons answer her browser with.
  const login = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: new URLSearchParams({ email: 'kate@example.test', password: PW }) });
  const cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const res = await fetch(`${base}/t/${kates}/people`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', Origin: base, Cookie: cookie }, body: JSON.stringify({ watch: '1' }) });
  const answer = await res.text();
  assert.equal(res.status, 200, answer);
  assert.match(answer, new RegExp(kates));
  assert.doesNotMatch(answer, /ZEBRA/);
});

test('the three tools say it the same way', async (t) => {
  const { rpc } = await world(t);
  const tools = (await rpc('tools/list', {})).tools;
  const says = ['task_create', 'task_update', 'task_type_set'].map((n) => tools.find((x) => x.name === n).inputSchema.properties.goal.description);
  for (const s of says) assert.match(s, /another workspace's goal.*strategy_get/s);
});
