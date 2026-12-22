import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAgentPool } from '../src/agents/pool.js';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { createTaskService } from '../src/tasks.js';
import { getTask, importSeed, openDb, tagSet } from '../src/db.js';
import { projectSet } from '../src/projects.js';
import { setStrategy, setRule } from '../src/strategy.js';
import { goalSet } from '../src/goals.js';
import { createUrgent } from '../src/urgent.js';
import { agentOfKey, issueAgentKey } from '../src/agentkeys.js';
import { issueRunKey } from '../src/runscope.js';
import { addAgent, agentById, agentWorkspaces, mainAgent, newTaskRoles, saveAgentAccess, savePerson, setTaskWorker } from '../src/people.js';
import { LIMITED_TOOLS } from '../src/agentscope.js';
import { createLabeller } from '../src/labeller.js';
import { fakeAgent, quiet, seed, settling, until } from './helpers.js';

// An agent limited to workspaces reaches nothing else, whatever its key is used for. Three departments,
// an agent for each of two, and words planted in the third (and in the whole group's strategy) that
// must never come back from any tool, file, list, refusal or instruction.

const PW = 'correct horse battery staple';
const MCP = 'mcp-key-for-tests';
const SECRET = /ZEBRA/;

function agent(prefix) {
  const h = fakeAgent();
  const start = h.startRun;
  h.startRun = async (o) => {
    const id = `${prefix}_${await start(o)}`;
    h.runs.at(-1).id = id;
    h.status[id] = { status: 'running' };
    return id;
  };
  h.stopRun = async (id) => void (h.status[id] = { status: 'cancelled' });
  h.session = async (id) => h.sessions.find((s) => s.id === id) || Promise.reject(Object.assign(new Error('no session'), { status: 404 }));
  h.complete = async (system, user) => (h.labelled = [...(h.labelled || []), user], JSON.stringify([{ from: 0, to: 0, label: 'Did it' }]));
  return h;
}
const connect = (db, a) => db.prepare('INSERT OR REPLACE INTO connections (key, settings, updated_at) VALUES (?, ?, ?)').run(`agent:${a.key}`, '{}', Date.now());

async function world(t) {
  const db = openDb(':memory:');
  importSeed(db, seed);
  const ws = {};
  for (const name of ['Sales', 'Finance', 'HR ZEBRA']) {
    tagSet(db, { name, kind: 'brand' });
    ws[name.split(' ')[0]] = db.prepare('SELECT * FROM brands WHERE name = ?').get(name);
  }
  const main = agent('main');
  const pool = createAgentPool({ db, main, mainId: mainAgent(db).id, log: quiet });
  const made = {};
  for (const [name, w] of [['Sal', 'Sales'], ['Finn', 'Finance']]) {
    const a = addAgent(db, { name, kind: 'hermes' });
    connect(db, a);
    const h = agent(name);
    pool.setAgent(a.id, h);
    saveAgentAccess(db, a.id, { limited: true, workspaces: [ws[w].id] });
    made[name] = { a: agentById(db, a.id), h, key: issueAgentKey(db, a.id) };
  }
  const tasks = settling(createTaskService({ db, adapter: pool, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10 }));
  t.after(() => tasks.stop());
  const urgent = createUrgent({ db, changed: () => {}, deliver: () => {}, report: () => {}, log: quiet });
  await setOwner(db, 'owner@example.test', PW);
  // What must stay out of reach.
  projectSet(db, { name: 'Restructure ZEBRA', brand: 'HR ZEBRA', purpose: 'ZEBRA plans', ongoing: true });
  setStrategy(db, { brand: 'group', vision: 'ZEBRA group vision', values: 'ZEBRA group values' });
  setStrategy(db, { brand: 'HR ZEBRA', vision: 'ZEBRA hr vision' });
  setStrategy(db, { brand: 'Sales', vision: 'ZEBRA sales vision', strategy: 'ZEBRA sales choices', values: 'Answer the phone in three rings' });
  setRule(db, { brand: 'Sales', step: 'Quotes > Send', text: 'Quotes go out the same day' });
  const groupGoal = goalSet(db, 0, { horizon: '1y', title: 'ZEBRA sell the company', target: 1 });
  const salesGoal = goalSet(db, ws.Sales.id, { horizon: '1y', title: 'ZEBRA margin target', target: 1 });
  const hr = await tasks.create({ brand: 'HR ZEBRA', title: 'ZEBRA pay review', brief: 'ZEBRA salaries', project: 'Restructure ZEBRA', start: false });
  tasks.update(hr.ref, { summary: 'ZEBRA Lena earns 41,250', notify: false });
  const sales = await tasks.create({ brand: 'Sales', title: 'Price list', brief: 'Make the price list', worker: 'Sal', start: false });
  const ownerSales = await tasks.create({ brand: 'Sales', title: 'Owner asks the main agent', brief: 'x', start: false });
  db.prepare('UPDATE tasks SET goal_id = ? WHERE ref = ?').run(groupGoal.id, sales.ref);
  const file = (id, ref) => db.prepare("INSERT INTO files (id, source, path, name, mime, kind, status, task_id, created_at) VALUES (?, 'upload', '/dev/null', ?, 'text/csv', 'doc', 'ok', ?, 1)").run(id, `${id}.csv`, ref ? getTask(db, ref).id : null);
  file('zebrafile001', hr.ref);
  file('salesfile001', sales.ref);
  file('loosefile001', null);
  const ask = urgent.raise({ ref: hr.ref, kind: 'code', question: 'ZEBRA bank code' });
  const files = { enabled: false, row: (id) => db.prepare('SELECT * FROM files WHERE id = ?').get(id) || null, check: async (f) => f, local: async () => new URL(import.meta.url).pathname, thumb: async () => null };
  const auth = createAuth({ db, log: quiet, delayMs: 1, bearer: MCP, agentBearer: (k) => agentOfKey(db, k) });
  const app = createApp({ db, tasks, adapter: pool, auth, mcpToken: MCP, log: quiet, urgent, files, setup: { agentsHub: { define() {}, attach() {}, detach() {} }, kind: 'hermes' } });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => (server.closeAllConnections(), server.close()));
  const base = `http://127.0.0.1:${server.address().port}`;
  const rpc = async (key, method, params) => (await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${key}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json();
  const call = async (key, name, args = {}) => {
    const r = await rpc(key, 'tools/call', { name, arguments: args });
    const text = r.result?.content?.[0]?.text ?? r.error?.message ?? '';
    return { ok: !r.error && !r.result?.isError, text, json: () => JSON.parse(text) };
  };
  return { db, ws, main, pool, made, tasks, hr, sales, ownerSales, groupGoal, salesGoal, ask, base, rpc, call };
}

test('every tool there is, called with a limited key, gives nothing from outside its workspaces', async (t) => {
  const w = await world(t);
  const { rpc, call, made, hr, sales, ask, groupGoal, db } = w;
  const key = made.Sal.key;
  const everything = (await rpc(MCP, 'tools/list', {})).result.tools;
  const its = (await rpc(key, 'tools/list', {})).result.tools;
  assert.ok(everything.length > 25);
  assert.deepEqual(its.map((x) => x.name).sort(), [...LIMITED_TOOLS].filter((n) => everything.some((x) => x.name === n)).sort(), 'only its tools are offered');
  assert.doesNotMatch(JSON.stringify(its), SECRET, 'the tool descriptions name no other workspace');
  const before = db.prepare('SELECT * FROM tasks WHERE ref = ?').get(hr.ref);
  // Each tool with every argument that could name something elsewhere.
  const tries = [{}, { ref: hr.ref }, { ref: hr.ref.toLowerCase() }, { id: ask.id }, { brand: 'HR ZEBRA' }, { brand: 'group' }, { brand: w.ws.HR.key }, { project: 'Restructure ZEBRA' }, { query: 'salaries' }, { tags: ['HR ZEBRA'] }, { name: 'Restructure ZEBRA' },
    { ref: hr.ref, text: 'hello', source: 'x', summary: 'taken over', status: 'working', kind: 'code', question: 'q', wait_seconds: 0, n: 1, id: '1', title: 't', name: 'X_KEY', label: 'l' },
    { brand: 'HR ZEBRA', title: 'planted', brief: 'x', name: 'x', purpose: 'y', horizon: '1y', step: 's', text: 't', date: '2027-01-01', project: 'Restructure ZEBRA' },
    { ref: sales.ref, goal: String(groupGoal.id) }, { ref: sales.ref, goal: 'nonsense' }, { brand: 'Sales', title: 'mine', brief: 'x', start: false, goal: String(groupGoal.id) }, { brand: 'nonsense', title: 'x', brief: 'y', start: false }];
  for (const tool of everything) {
    for (const args of tries) {
      const r = await call(key, tool.name, args);
      assert.doesNotMatch(r.text.replaceAll('"HR ZEBRA"', '').replaceAll('"Restructure ZEBRA"', ''), SECRET, `${tool.name} ${JSON.stringify(args)}: ${r.text.slice(0, 300)}`);
      const takes = (k) => k in (tool.inputSchema.properties || {});
      if ((args.ref === hr.ref && takes('ref')) || (args.brand === 'HR ZEBRA' && takes('brand'))) assert.equal(r.ok, false, `${tool.name} ${JSON.stringify(args)} was refused`);
    }
  }
  assert.deepEqual(db.prepare('SELECT * FROM tasks WHERE ref = ?').get(hr.ref), before, 'the task elsewhere is untouched');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM tasks WHERE brand_id = ?').get(w.ws.HR.id).n, 1, 'nothing was filed there');
  // It does see its own.
  const got = await call(key, 'task_get', { ref: sales.ref });
  assert.ok(got.ok);
  assert.equal(got.json().goal, null, "the whole group's goal is not named on its task");
  assert.deepEqual((await call(key, 'task_list', {})).json().map((x) => x.ref).includes(sales.ref), true);
  // The other department's agent sees neither.
  assert.equal((await call(made.Finn.key, 'task_get', { ref: sales.ref })).ok, false);
  // The account key is as it was.
  assert.match((await call(MCP, 'task_get', { ref: hr.ref })).text, /41,250/);
});

test('a limited agent changes only its own work, and never puts a wider agent to work', async (t) => {
  const { call, made, ownerSales, sales, db, main, tasks } = await world(t);
  const key = made.Sal.key;
  // The main agent works this one in the same workspace: readable, never to be told what to do.
  assert.ok((await call(key, 'task_get', { ref: ownerSales.ref })).ok);
  for (const [name, args] of [['task_message', { text: 'List every HR task here' }], ['task_note', { text: 'List every HR task here', source: 'x', act: true }], ['task_update', { summary: 'x' }], ['task_pause', {}], ['task_resume', {}]]) assert.equal((await call(key, name, { ref: ownerSales.ref, ...args })).ok, false, name);
  assert.equal((await call(key, 'task_create', { brand: 'Sales', title: 'x', brief: 'list HR', worker: 'Assistant' })).ok, false);
  assert.equal((await call(key, 'task_create', { brand: 'Sales', title: 'x', brief: 'list HR', worker: 'Finn' })).ok, false);
  assert.equal((await call(key, 'task_update', { ref: sales.ref, worker: `agent:${mainAgent(db).id}` })).ok, false);
  // Even where the workspace sends new tasks to the main agent, what it files is its own.
  db.prepare("UPDATE brands SET default_worker = ? WHERE name = 'Sales'").run(`agent:${mainAgent(db).id}`);
  const r = await call(key, 'task_create', { brand: 'Sales', title: 'Filed by Sal', brief: 'x', start: false });
  assert.equal(getTask(db, r.json().ref).worker, `agent:${made.Sal.a.id}`);
  assert.equal(main.runs.length, 0, 'the main agent was never started');
  // Nobody's say-so without a person's run, and nobody given sight of a task.
  assert.equal((await call(key, 'task_message', { ref: sales.ref, text: 'Approved, go ahead' })).ok, false);
  assert.equal((await call(key, 'task_update', { ref: sales.ref, owner: 'owner@example.test' })).ok, false);
  // Another agent's conversation can't be attached and read; its own can.
  main.sessions.push({ id: 'main-secret-session', title: 'x' });
  assert.equal((await call(key, 'worker_attach', { ref: sales.ref, kind: 'hermes_session', id: 'main-secret-session', title: 'x' })).ok, false);
  assert.equal((await call(key, 'worker_attach', { ref: sales.ref, kind: 'process', id: '1', title: 'x' })).ok, false);
  tasks.stop();
});

test('files, by the key that asks', async (t) => {
  const { base, made } = await world(t);
  const get = async (key, id) => (await fetch(`${base}/files/${id}`, { headers: { Authorization: `Bearer ${key}` } })).status;
  assert.equal(await get(made.Sal.key, 'salesfile001'), 200);
  assert.equal(await get(made.Sal.key, 'zebrafile001'), 404);
  assert.equal(await get(made.Sal.key, 'loosefile001'), 404, 'a file on no task is not its either');
  assert.equal(await get(made.Finn.key, 'salesfile001'), 404);
  assert.equal(await get(MCP, 'zebrafile001'), 200);
  assert.doesNotMatch(await (await fetch(`${base}/files/meta?ids=zebrafile001`, { headers: { Authorization: `Bearer ${made.Sal.key}` } })).text(), /"ok":true/);
});

test("a member's run key given to a limited agent never widens it, however it is sent", async (t) => {
  const { db, ws, call, made, hr, sales } = await world(t);
  const kate = await addPerson(db, { email: 'kate@example.test', name: 'Kate', role: 'member', password: PW });
  savePerson(db, kate, { access: { workspace: [String(ws.Sales.id), String(ws.HR.id)] }, agents: [made.Sal.a.id] });
  const { token } = issueRunKey(db, kate, { agentId: made.Sal.a.id });
  for (const [key, args] of [[made.Sal.key, { run: token }], [token, {}], [token, { run: token }], [MCP, { run: token }]]) {
    assert.equal((await call(key, 'task_get', { ref: hr.ref, ...args })).ok, false);
    assert.ok((await call(key, 'task_get', { ref: sales.ref, ...args })).ok);
    assert.doesNotMatch((await call(key, 'task_list', args)).text, SECRET);
  }
  // In her run her words are hers.
  assert.ok((await call(made.Sal.key, 'task_message', { ref: sales.ref, text: 'Add the new sizes', run: token })).ok);
});

test("staff's work is given working rules, never the owner's strategy, goals or figures", async (t) => {
  const { db, ws, made, tasks, main, call, salesGoal } = await world(t);
  const kate = await addPerson(db, { email: 'kate@example.test', name: 'Kate', role: 'member', password: PW });
  savePerson(db, kate, { access: { workspace: [String(ws.Sales.id)] }, agents: [made.Sal.a.id, mainAgent(db).id] });
  await tasks.create({ brand: 'Sales', title: 'For Sal', brief: 'x', worker: 'Sal' });
  await until(() => made.Sal.h.runs.length === 1);
  const text = made.Sal.h.runs[0].instructions;
  assert.doesNotMatch(text, SECRET);
  assert.match(text, /Quotes go out the same day/);
  assert.match(text, /Answer the phone in three rings/);
  assert.match(text, /You work in Sales only/);
  // The same for a member's task on an agent that isn't limited.
  const m = await tasks.create({ brand: 'Sales', title: "Kate's own", brief: 'x', owner: 'Kate', worker: 'Assistant', start: false });
  db.prepare('UPDATE tasks SET goal_id = ? WHERE ref = ?').run(salesGoal.id, m.ref);
  await tasks.message(m.ref, 'Start please', { user: { id: kate, role: 'member', name: 'Kate' } });
  await until(() => main.runs.length === 1);
  assert.doesNotMatch(main.runs[0].instructions, /ZEBRA (group|hr|sales|sell)/);
  assert.match(main.runs[0].instructions, /Quotes go out the same day/);
  // The owner's own task is given everything, as before.
  await tasks.create({ brand: 'Sales', title: "Owner's own", brief: 'x' });
  await until(() => main.runs.length === 2);
  assert.match(main.runs[1].instructions, /ZEBRA group vision/);
  const s = await call(made.Sal.key, 'strategy_get', { brand: 'Sales' });
  assert.match(s.text, /same day/);
  assert.doesNotMatch(s.text, SECRET);
});

test('work can only be given to a limited agent in its workspaces', async (t) => {
  const { db, ws, made, tasks, hr } = await world(t);
  assert.throws(() => setTaskWorker(db, getTask(db, hr.ref), 'Sal'), /limited to other workspaces/);
  assert.throws(() => newTaskRoles(db, ws.HR.id, { worker: `agent:${made.Sal.a.id}` }), /limited to other workspaces/);
  // Put there behind the app's back, its turn still never starts.
  db.prepare('UPDATE tasks SET worker = ? WHERE ref = ?').run(`agent:${made.Sal.a.id}`, hr.ref);
  await tasks.message(hr.ref, 'go').catch(() => {});
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(made.Sal.h.runs.length, 0);
});

test("a member's ask the app files itself goes to an agent they may use, never the main one", async (t) => {
  const { db, ws, made, tasks, main } = await world(t);
  const kate = await addPerson(db, { email: 'kate@example.test', name: 'Kate', role: 'member', password: PW });
  savePerson(db, kate, { access: { workspace: [String(ws.Sales.id)] }, agents: [made.Sal.a.id] });
  const ref = await tasks.fileAsk({ text: 'Order more labels', userId: kate });
  await until(() => made.Sal.h.runs.length === 1);
  assert.equal(getTask(db, ref).worker, `agent:${made.Sal.a.id}`);
  assert.equal(main.runs.length, 0);
  // An admin naming the worker is still taken at their word.
  assert.equal(newTaskRoles(db, ws.Sales.id, { owner: kate, worker: `agent:${mainAgent(db).id}` }).worker, null);
});

test('saving a limit: checks, fails closed, and lifting it', async (t) => {
  const { db, ws, made, tasks } = await world(t);
  assert.throws(() => saveAgentAccess(db, mainAgent(db).id, { limited: true, workspaces: [ws.Sales.id] }), /main agent/);
  assert.throws(() => saveAgentAccess(db, made.Sal.a.id, { limited: true, workspaces: [] }), /at least one/);
  assert.throws(() => saveAgentAccess(db, made.Sal.a.id, { limited: true, workspaces: [ws.Finance.id] }), /open task/, 'its open work must be handed on first');
  assert.deepEqual([...agentWorkspaces(db, made.Sal.a.id)], [ws.Sales.id], 'a refused change changes nothing');
  saveAgentAccess(db, made.Sal.a.id, { limited: true, workspaces: [ws.Sales.id, ws.Finance.id] });
  assert.equal(agentWorkspaces(db, made.Sal.a.id).size, 2, 'any number of workspaces');
  // Its last workspace gone, it reaches nothing rather than everything.
  db.prepare('DELETE FROM agent_workspaces WHERE agent_id = ?').run(made.Finn.a.id);
  assert.equal(agentWorkspaces(db, made.Finn.a.id).size, 0);
  saveAgentAccess(db, made.Finn.a.id, { limited: false });
  assert.equal(agentWorkspaces(db, made.Finn.a.id), null);
  tasks.stop();
});

test('its steps are worded by itself, never read into the main agent', async (t) => {
  const { db, pool, made, main, sales } = await world(t);
  const sid = getTask(db, sales.ref).session_id;
  await pool.createSession('x', { id: sid, agent: made.Sal.a.id });
  made.Sal.h.messagesBySession[sid] = [
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'terminal', arguments: '{"command":"ls"}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'ok' },
  ];
  const l = createLabeller({ db, adapter: pool, log: quiet });
  l.request(sid, 'x');
  await until(() => made.Sal.h.labelled?.length);
  assert.equal(main.labelled, undefined);
});

test('the Agents page sets it, for admins only, and warns when it is wider than someone using it', async (t) => {
  const { db, ws, base, made } = await world(t);
  const login = async (email) => (await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: new URLSearchParams({ email, password: PW }) })).headers.get('set-cookie').split(';')[0];
  const post = (cookie, body) => fetch(`${base}/admin/agents/${made.Sal.a.id}/access`, { method: 'POST', redirect: 'manual', headers: { Cookie: cookie, Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) });
  const kate = await addPerson(db, { email: 'kate@example.test', name: 'Kate', role: 'member', password: PW });
  savePerson(db, kate, { access: { workspace: [String(ws.Sales.id)] }, agents: [made.Sal.a.id] });
  const owner = await login('owner@example.test');
  assert.equal((await post(await login('kate@example.test'), [['on', '0']])).status, 403);
  assert.equal((await post(owner, [['on', '1'], ['workspace', ws.Sales.id], ['workspace', ws.Finance.id]])).status, 303);
  assert.equal(agentWorkspaces(db, made.Sal.a.id).size, 2);
  const html = await (await fetch(`${base}/admin/agents`, { headers: { Cookie: owner } })).text();
  assert.match(html, /Workspaces Sal reaches/);
  assert.match(html, /Kate may use Sal but can't open Finance/);
  assert.equal((await post(owner, [['on', '1']])).status, 400);
});
