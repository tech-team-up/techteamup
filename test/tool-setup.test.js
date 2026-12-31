import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { addAgent, agentById, mainAgent, saveAgentAccess, savePerson } from '../src/people.js';
import { agentOfKey, issueAgentKey } from '../src/agentkeys.js';
import { issueRunKey } from '../src/runscope.js';
import { createGate } from '../src/gated.js';
import { createKeyAsks } from '../src/keyasks.js';
import { createRepeats } from '../src/repeats.js';
import { createSecretBox } from '../src/secretbox.js';
import { createWorkers } from '../src/workers.js';
import { runInstructions } from '../src/tasks.js';
import { quiet, setup } from './helpers.js';

// A tool that needs something set up on the install (src/toolneeds.js) is never offered as if it worked
// where that is missing. An agent once followed key_request's description on an install with no way to
// hand keys over, was refused, and the refusal named nothing it could do instead.

const PW = 'correct horse battery staple';
const MCP = 'mcp-key-for-tests';
// Every tool that depends on set-up. One that starts to depend on it goes in src/toolneeds.js and here.
const DEPENDS = ['action_request', 'browser_sign_in', 'connection_request', 'connections', 'key_request', 'keys_list', 'task_repeat', 'whatsapp_read', 'worker_attach'];
// Those still worth calling without it: the call goes ahead, and the description says what is missing.
const STILL_WORKS = ['worker_attach'];

const listen = (s) => new Promise((r) => {
  const x = s.listen(0, '127.0.0.1', () => r(x));
});

// deliverTo: the added agents the delivery command serves (null = no command at all).
async function install(t, { full = false, deliver = full, deliverTo = [] } = {}) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  await setOwner(ctx.db, 'owner@example.test', PW);
  const errors = [];
  const errorLog = { record: (e) => errors.push(e), list: () => [], mark: () => [] };
  const box = createSecretBox(Buffer.alloc(32, 9));
  const keyAsks = createKeyAsks({ db: ctx.db, deliver: deliver ? [process.execPath, '-e', '0'] : null, agents: deliverTo, log: quiet });
  const workers = createWorkers({ db: ctx.db, adapter: ctx.adapter, log: quiet, procs: full ? async () => ({ procs: {} }) : null });
  t.after(() => workers.stop?.());
  const repeats = createRepeats({ db: ctx.db, tasks: ctx.tasks, on: full, log: quiet });
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 1, bearer: MCP, agentBearer: (k) => agentOfKey(ctx.db, k) });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, mcpToken: MCP, gateBox: box, keyAsks, workers, repeats, errors: errorLog, log: quiet, ...(full ? { whatsapp: { on: true, read: async () => ({ messages: [] }) }, browserGate: { url: 'http://127.0.0.1:9', key: 'k' } } : {}) });
  const server = await listen(http.createServer(app));
  t.after(() => (server.closeAllConnections(), server.close()));
  const base = `http://127.0.0.1:${server.address().port}`;
  const rpc = async (method, params, key = MCP) => (await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${key}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json();
  const list = async (key) => Object.fromEntries((await rpc('tools/list', {}, key)).result.tools.map((x) => [x.name, x]));
  const call = async (name, args, key) => {
    const r = await rpc('tools/call', { name, arguments: args }, key);
    const text = r.result?.content?.[0]?.text ?? r.error?.message ?? '';
    return { error: !!(r.error || r.result?.isError), text, data: (() => { try { return JSON.parse(text); } catch { return null; } })() };
  };
  const task = await ctx.tasks.create({ brand: 'SC', title: 'Read the stock', brief: 'b', start: false });
  return { ...ctx, base, list, call, task, errors, box, keyAsks };
}

const argsFor = (ref) => ({
  action_request: { ref },
  browser_sign_in: { ref, url: 'https://shop.example/', why: 'To read the orders' },
  connection_request: { ref, system: 'Shop', url: 'https://shop.example/' },
  connections: {},
  key_request: { ref, name: 'DEMO_TOKEN', label: 'Demo' },
  keys_list: {},
  task_repeat: { ref },
  whatsapp_read: {},
  worker_attach: { ref, kind: 'process', id: '4242', title: 'Long export' },
});

test('every tool that depends on set-up says so where it is missing, and nothing else changes', async (t) => {
  const bare = await install(t);
  const full = await install(t, { full: true });
  const without = await bare.list();
  const withAll = await full.list();
  const differ = Object.keys({ ...without, ...withAll }).filter((n) => JSON.stringify(without[n]) !== JSON.stringify(withAll[n])).sort();
  assert.deepEqual(differ, DEPENDS, 'what the agent is told differs for these tools and no others');
  const args = argsFor(bare.task.ref);
  for (const name of DEPENDS) {
    assert.ok(withAll[name], `${name} is offered where it is set up`);
    assert.doesNotMatch(withAll[name].description, /not set up here/i, name);
    if (without[name]) assert.match(without[name].description, /^Not (all )?set up here/, `${name} opens by saying so`);
    // An agent that read the old list, or was told of the tool some other way, calls it all the same.
    const r = await bare.call(name, args[name]);
    assert.equal(r.error, false, `${name}: ${r.text}`);
    if (STILL_WORKS.includes(name)) continue;
    assert.ok(r.data?.refused, `${name} answers in words: ${r.text}`);
    assert.doesNotMatch(r.text, /unknown tool|not found|disabled/i);
    assert.match(r.data.refused, /Nothing was/, `${name} says nothing was done`);
  }
  assert.deepEqual(bare.errors, [], 'none of it is a fault in the app');
  // Set up, each does its job.
  for (const name of DEPENDS) {
    const r = await full.call(name, argsFor(full.task.ref)[name]);
    assert.ok(!r.error && !r.data.refused, `${name}: ${r.text}`);
  }
});

test('with no way to hand keys over, the agent is given a route that puts no key in a chat', async (t) => {
  const x = await install(t);
  const tools = await x.list();
  const said = (await x.call('key_request', argsFor(x.task.ref).key_request)).data.refused;
  for (const text of [tools.key_request.description, said]) {
    assert.match(text, /password vault you already use/);
    assert.match(text, /an admin/);
    assert.match(text, /Never ask anyone to put a key, token or password in a chat/);
    assert.doesNotMatch(text, /always use this|secure page/);
  }
  assert.equal(tools.keys_list, undefined, 'no list of keys it can never have');
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM key_asks').get().n, 0);
});

test('keys: each agent is told what is true for it, with and without a run key', async (t) => {
  const x = await install(t, { deliver: true, deliverTo: ['a2'] });
  const db = x.db;
  const served = addAgent(db, { name: 'Sal', kind: 'hermes' });
  const other = addAgent(db, { name: 'Finn', kind: 'hermes' });
  const limited = addAgent(db, { name: 'Lee', kind: 'hermes' });
  assert.equal(agentById(db, served.id).key, 'a2');
  const sc = db.prepare("SELECT id FROM brands WHERE key = 'SC'").get().id;
  saveAgentAccess(db, limited.id, { limited: true, workspaces: [sc] });
  const priya = await addPerson(db, { email: 'priya@example.test', name: 'Priya', role: 'member', password: PW });
  savePerson(db, priya, { access: { workspace: [String(sc)] }, agents: [mainAgent(db).id, served.id, other.id, limited.id] });
  const taskId = db.prepare('SELECT id FROM tasks WHERE ref = ?').get(x.task.ref).id;
  const run = (agentId) => issueRunKey(db, priya, { taskId, agentId }).token;
  const ask = argsFor(x.task.ref).key_request;
  const ON = /^Ask for a key, token or password your work needs/;
  const OFF = /^Not set up here/;
  for (const [who, a, on] of [['main', mainAgent(db), true], ['a served agent', served, true], ['one the command does not serve', other, false], ['a limited one', limited, false]]) {
    const own = who === 'main' ? MCP : issueAgentKey(db, a.id);
    // Its own key alone; that with a run key as an argument; a run key as the key itself.
    for (const [how, key, more] of [['own key', own, {}], ['own key and run key', own, { run: run(a.id) }], ['run key', run(a.id), {}]]) {
      const label = `${who}, ${how}`;
      const tools = await x.list(key);
      assert.match(tools.key_request.description, on ? ON : OFF, label);
      assert.equal(!!tools.keys_list, on, label);
      if (who === 'a limited one' && how === 'own key') db.prepare('UPDATE tasks SET worker = ? WHERE id = ?').run(`agent:${a.id}`, taskId);
      const r = await x.call('key_request', { ...ask, name: `K_${a.id}_TOKEN`, ...more }, key);
      assert.equal(r.error, false, `${label}: ${r.text}`);
      if (!on) {
        assert.match(r.data.refused, /AGENT_COMMANDS_FOR/, `${label}: the reason is its own, not that no command is set`);
        continue;
      }
      assert.equal(r.data.status, 'open', label);
      assert.equal(db.prepare('SELECT agent FROM key_asks WHERE id = ?').get(r.data.id).agent, a.id === served.id ? 'a2' : 'main', `${label}: it goes to the agent that asked`);
    }
  }
});

test('a system set up for approvals later works at once, even for an agent told there was none', async (t) => {
  const x = await install(t);
  assert.match((await x.list()).action_request.description, /^Not set up here/);
  const set = createGate({ db: x.db, box: x.box, person: () => 'Owner', isOwner: () => true, secondStep: () => true });
  set.saveSystem({ id: 1, role: 'admin' }, 's', { name: 'Books', baseUrl: 'http://127.0.0.1:9', headers: {}, actions: { pay: { kind: 'payment', label: 'Pay', method: 'POST', path: '/pay', amount: 'amount', fields: { invoice: 'text', amount: 'number' } } } });
  assert.equal((await x.call('action_request', { ref: x.task.ref })).data.can_ask[0].system, 'Books');
  assert.match((await x.list()).action_request.description, /^Ask for one action/);
});

test('where the app cannot see the agent\'s processes, attaching one says it has to be ended by hand', async (t) => {
  const x = await install(t);
  assert.match((await x.list()).worker_attach.description, /^Not all set up here[^.]*\. .*worker_update/);
  const r = await x.call('worker_attach', argsFor(x.task.ref).worker_attach);
  assert.match(r.data.note, /worker_update/);
});

test('the run rules send an agent to a live browser only where there may be one', (t) => {
  const before = process.env.LIVE_BROWSER_HOSTS;
  t.after(() => (before === undefined ? delete process.env.LIVE_BROWSER_HOSTS : (process.env.LIVE_BROWSER_HOSTS = before)));
  const task = { ref: 'SC-1', title: 'T', tags: [] };
  delete process.env.LIVE_BROWSER_HOSTS;
  const none = runInstructions(task, 'https://app.test');
  assert.doesNotMatch(none, /live_url/);
  assert.match(none, /a Browserbase session if you have an account there/);
  process.env.LIVE_BROWSER_HOSTS = 'browser.example:10020';
  assert.match(runInstructions(task, 'https://app.test'), /this install's own live browser \(its live_url\)/);
});
