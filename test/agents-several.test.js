import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAgentPool, mergeByTime } from '../src/agents/pool.js';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { createTaskService, conversationText } from '../src/tasks.js';
import { getTask, importSeed, openDb } from '../src/db.js';
import { readNamesFrom } from '../src/names.js';
import { agentOfKey, issueAgentKey } from '../src/agentkeys.js';
import { accountOwnerId, addAgent, agentById, agentReady, mainAgent, mayUseAgent, newTaskRoles, pauseAgent, removeAgent, savePerson, setTaskWorker, severalAgents } from '../src/people.js';
import { fakeAgent, quiet, seed, settling, until } from './helpers.js';

// Several agents in one workspace (SYS-1355): each task runs on its own agent's connection, a
// handover passes the conversation on, every agent shows in the Worker lists and has its own Call
// button, members use only the agents they are given, and a one-agent install looks as it did.

const PW = 'correct horse battery staple';
const MCP = 'mcp-key-for-tests';

// A second stand-in agent whose run ids never collide with the first's.
// A run that ends with the task still Working gets a nudge turn, so each test's runs end the way an
// agent's do: the task asks the owner something first.
const settle = async (tasks, db, ref, agent) => {
  tasks.update(ref, { status: 'needs_you', needs: 'Check it' });
  for (const r of agent.runs) agent.status[r.id] = { status: 'completed' };
  await until(() => !tasks.activeRun(getTask(db, ref).id));
};
const stoppable = (h) => {
  h.stopRun = async (id) => {
    h.status[id] = { status: 'cancelled' };
  };
  return h;
};
function otherAgent(prefix) {
  const h = stoppable(fakeAgent());
  const start = h.startRun;
  h.startRun = async (opts) => {
    const id = await start(opts);
    const mine = `${prefix}_${id}`;
    h.status[mine] = h.status[id];
    h.runs[h.runs.length - 1].id = mine;
    return mine;
  };
  return h;
}
const connect = (db, a) => db.prepare('INSERT OR REPLACE INTO connections (key, settings, updated_at) VALUES (?, ?, ?)').run(`agent:${a.key}`, '{}', Date.now());

function twoAgents() {
  const db = openDb(':memory:');
  importSeed(db, seed);
  const one = stoppable(fakeAgent());
  const two = otherAgent('alfred');
  const pool = createAgentPool({ db, main: one, mainId: mainAgent(db).id, log: quiet });
  const alfred = addAgent(db, { name: 'Alfred', kind: 'hermes' });
  connect(db, alfred);
  pool.setAgent(alfred.id, two);
  const tasks = settling(createTaskService({ db, adapter: pool, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10 }));
  return { db, one, two, pool, alfred, tasks };
}

test('each task runs on the connection of the agent that works it', async (t) => {
  const { db, one, two, pool, tasks } = twoAgents();
  t.after(() => tasks.stop());
  const a = await tasks.create({ brand: 'SC', title: 'For the main agent', brief: 'Do A' });
  const b = await tasks.create({ brand: 'SC', title: 'For Alfred', brief: 'Do B', worker: 'Alfred' });
  assert.equal(one.runs.length, 1, 'the main agent ran its own task only');
  assert.equal(two.runs.length, 1, "Alfred ran his task on his own connection");
  const sa = getTask(db, a.ref).session_id;
  const sb = getTask(db, b.ref).session_id;
  assert.equal(one.runs[0].sessionId, sa);
  assert.equal(two.runs[0].sessionId, sb);
  assert.ok(two.sessions.some((s) => s.id === sb) && !one.sessions.some((s) => s.id === sb), "Alfred's conversation is made on Alfred only");
  assert.match(two.runs[0].input, /Do B/);
  // Its run is read, followed and stopped on Alfred, never the main agent.
  assert.equal(pool.agentOfRun(two.runs[0].id), agentById(db, db.prepare("SELECT id FROM agents WHERE name = 'Alfred'").get().id).id);
  assert.deepEqual(await pool.getRun(two.runs[0].id), { status: 'running' });
  assert.equal(pool.holderOf(sb), db.prepare("SELECT id FROM agents WHERE name = 'Alfred'").get().id);
  assert.equal(pool.holderOf(sa), mainAgent(db).id);
  assert.equal(tasks.publicTask(getTask(db, b.ref)).worker, 'Alfred (agent)');
});

test('handing a task to another agent passes its conversation on, and the page keeps the whole history', async (t) => {
  const { db, one, two, pool, tasks } = twoAgents();
  t.after(() => tasks.stop());
  const a = await tasks.create({ brand: 'SC', title: 'Started on the main agent', brief: 'Count the stands' });
  const sid = getTask(db, a.ref).session_id;
  one.messagesBySession[sid] = [
    { role: 'user', content: 'Count the stands', timestamp: 100 },
    { role: 'assistant', content: 'There are 14 stands so far.', timestamp: 101 },
  ];
  await settle(tasks, db, a.ref, one);
  tasks.assign(a.ref, { worker: 'Alfred' }, { by: { id: accountOwnerId(db) } });
  await until(() => two.runs.length === 1);
  const run = two.runs[0];
  assert.equal(run.sessionId, sid, 'the same conversation id, now on Alfred');
  assert.ok(two.sessions.some((s) => s.id === sid));
  assert.match(run.input, /from Assistant, another agent/);
  assert.match(run.input, /There are 14 stands so far\./, 'what was said goes with it');
  assert.match(run.input, /Count the stands/);
  // From now on Alfred holds it; reading it back gives both agents' parts in time order.
  assert.equal(pool.holderOf(sid), db.prepare("SELECT id FROM agents WHERE name = 'Alfred'").get().id);
  two.messagesBySession[sid] = [{ role: 'assistant', content: 'Alfred here: 15 now.', timestamp: 200 }];
  const all = await pool.messages(sid);
  assert.deepEqual(all.map((m) => m.content), ['Count the stands', 'There are 14 stands so far.', 'Alfred here: 15 now.']);
  // The next message goes to Alfred, not the main agent.
  await settle(tasks, db, a.ref, two);
  const before = one.runs.length;
  await tasks.message(a.ref, 'And the counters?');
  await until(() => two.runs.length === 2);
  assert.equal(one.runs.length, before);
  assert.equal(two.runs[1].sessionId, sid);
});

test('a paused agent takes no new turns until it carries on; work only goes to ready agents', async (t) => {
  const { db, two, alfred, tasks } = twoAgents();
  t.after(() => tasks.stop());
  const b = await tasks.create({ brand: 'SC', title: 'Alfred task', brief: 'x', worker: 'Alfred' });
  await settle(tasks, db, b.ref, two);
  pauseAgent(db, alfred.id, true);
  assert.equal(agentReady(db, agentById(db, alfred.id)), false);
  void tasks.message(b.ref, 'One more thing');
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(two.runs.length, 1, 'held while paused');
  // New work can't be handed to it meanwhile.
  const c = await tasks.create({ brand: 'SC', title: 'Main task', brief: 'y', start: false });
  assert.throws(() => setTaskWorker(db, getTask(db, c.ref), 'Alfred'), /Alfred is paused/);
  pauseAgent(db, alfred.id, false);
  await until(() => two.runs.length === 2, 5000);
  assert.match(two.runs[1].input, /One more thing/);
  // An agent never connected is never given work.
  const cody = addAgent(db, { name: 'Cody' });
  assert.throws(() => setTaskWorker(db, getTask(db, c.ref), 'Cody'), /isn't connected yet/);
  await assert.rejects(tasks.create({ brand: 'SC', title: 'z', brief: 'z', worker: 'Cody', start: false }), /isn't connected yet/);
  removeAgent(db, cody.id);
});

test('agent rules: names, keys, the agent filing a task works it, removal', () => {
  const db = openDb(':memory:');
  importSeed(db, seed);
  assert.equal(severalAgents(db), false, 'a new install has its one agent');
  const main = mainAgent(db);
  const alfred = addAgent(db, { name: 'Alfred' });
  assert.equal(alfred.key, `a${alfred.id}`);
  assert.equal(severalAgents(db), true);
  assert.throws(() => addAgent(db, { name: 'alfred' }), /already called/);
  assert.throws(() => addAgent(db, { name: ' ' }), /Give the agent a name/);
  assert.throws(() => removeAgent(db, main.id), /main agent cannot be removed/);
  // Its own key: only the hash is kept, and it names the agent.
  const key = issueAgentKey(db, alfred.id);
  assert.notEqual(agentById(db, alfred.id).key_hash, key);
  assert.equal(agentOfKey(db, key), alfred.id);
  assert.equal(agentOfKey(db, `${key}x`), null);
  const again = issueAgentKey(db, alfred.id);
  assert.equal(agentOfKey(db, key), null, 'a new key ends the old one');
  assert.equal(agentOfKey(db, again), alfred.id);
  // The agent filing a task works it when nothing else is said, once connected.
  const sc = db.prepare("SELECT id FROM brands WHERE key = 'SC'").get().id;
  assert.equal(newTaskRoles(db, sc, { caller: alfred.id }).worker, null, 'not connected: the main agent works it');
  connect(db, alfred);
  assert.equal(newTaskRoles(db, sc, { caller: alfred.id }).worker, `agent:${alfred.id}`);
  assert.equal(newTaskRoles(db, sc, { caller: main.id }).worker, null);
  assert.equal(newTaskRoles(db, sc, { caller: alfred.id, worker: `agent:${main.id}` }).worker, null, 'a named worker wins');
  // Removed: its connection and access go; nothing points at it.
  db.prepare("UPDATE brands SET default_worker = ? WHERE id = ?").run(`agent:${alfred.id}`, sc);
  removeAgent(db, alfred.id);
  assert.equal(agentById(db, alfred.id), null);
  assert.equal(db.prepare('SELECT default_worker FROM brands WHERE id = ?').get(sc).default_worker, '');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM connections WHERE key = ?").get(`agent:${alfred.key}`).n, 0);
  assert.equal(mayUseAgent(db, null, alfred.id), false);
  assert.equal(severalAgents(db), false);
});

test('the conversation handed over is plain lines, newest kept when long', () => {
  const msgs = [
    { role: 'user', content: 'Hello' },
    { role: 'tool', content: 'ignored' },
    { role: 'assistant', content: [{ type: 'text', text: 'Hi there' }] },
    { role: 'assistant', content: '', tool_calls: [{ id: 1 }] },
  ];
  assert.equal(conversationText(msgs, { owner: 'Tom', agent: 'Jeeves' }), 'Tom: Hello\n\nJeeves: Hi there');
  const long = conversationText([{ role: 'user', content: 'a'.repeat(3000) }, { role: 'user', content: 'b'.repeat(3000) }], { max: 2000 });
  assert.match(long, /^\(earlier part left out\)/);
  assert.match(long, /b{100}$/);
  assert.deepEqual(mergeByTime([[{ timestamp: 1, n: 1 }, { timestamp: 3, n: 3 }], [{ timestamp: 2, n: 2 }]]).map((m) => m.n), [1, 2, 3]);
});

// --- the app: Agents page, Worker lists, calls, names and member access ----------------------------
async function serve(t, ctx) {
  t.after(() => ctx.tasks.stop());
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 1, bearer: MCP, agentBearer: (k) => !!agentOfKey(ctx.db, k) });
  const hub = { added: [], define: (a) => hub.added.push(a.id), attach() {}, detach() {} };
  const a = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.pool, auth, mcpToken: MCP, urgentToken: 'u', log: quiet, setup: { agentsHub: hub, kind: 'hermes' } });
  const server = await new Promise((r) => {
    const s = a.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = async (email) => {
    const r = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: new URLSearchParams({ email, password: PW, next: '/' }) });
    return r.headers.get('set-cookie').split(';')[0];
  };
  const get = async (cookie, p) => (await fetch(`${base}${p}`, { headers: { Cookie: cookie } })).text();
  const post = (cookie, p, body) => fetch(`${base}${p}`, { method: 'POST', redirect: 'manual', headers: { Cookie: cookie, Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) });
  return { base, login, get, post, hub };
}

test('one agent: the app reads exactly as before', async (t) => {
  const db = openDb(':memory:');
  importSeed(db, seed);
  readNamesFrom({ several: () => severalAgents(db) });
  const one = fakeAgent();
  const pool = createAgentPool({ db, main: one, mainId: mainAgent(db).id, log: quiet });
  const tasks = settling(createTaskService({ db, adapter: pool, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10 }));
  const { login, get } = await serve(t, { db, tasks, pool });
  await setOwner(db, 'owner@example.test', PW);
  const cookie = await login('owner@example.test');
  const { ref } = await tasks.create({ brand: 'SC', title: 'Solo task', brief: 'x', start: false });
  const page = await get(cookie, `/t/${ref}`);
  assert.match(page, /Message Assistant/);
  assert.match(page, /data-who="Assistant"/);
  assert.doesNotMatch(page, /data-part="people"/, 'one person, one agent: no people row');
  assert.doesNotMatch(page, /data-call-pick/);
  assert.match(page, /<span class="nav-label">Call Assistant<\/span>/);
  const list = await get(cookie, '/');
  assert.match(list, /Ask Assistant anything/);
  const agents = await get(cookie, '/admin/agents');
  assert.match(agents, /Add an agent/);
  assert.doesNotMatch(agents, /agent-ctl/, 'no pause or remove controls on the only agent');
});

test('several agents: Worker list, a Call button per agent, the right name per task, and the Agents page', async (t) => {
  const ctx = twoAgents();
  const { db, tasks, alfred } = ctx;
  readNamesFrom({ several: () => severalAgents(db) });
  const { login, get, post, hub } = await serve(t, ctx);
  await setOwner(db, 'owner@example.test', PW);
  const cookie = await login('owner@example.test');
  const { ref } = await tasks.create({ brand: 'SC', title: 'Alfred works this', brief: 'x', worker: 'Alfred', start: false });
  const page = await get(cookie, `/t/${ref}`);
  assert.match(page, /Message Alfred/, 'the message box names the agent working it');
  assert.match(page, /class="call-btn[^"]*" data-call[^>]*data-who="Alfred"/, 'the task Call rings Alfred');
  assert.match(page, /data-part="people"/, 'two agents: the worker can be chosen');
  const worker = page.match(/<select name="worker">([\s\S]*?)<\/select>/)[1];
  assert.match(worker, />Assistant</);
  assert.match(worker, /value="agent:\d+" selected>Alfred</);
  // A Call button per agent in the sidebar; the top bar asks which.
  assert.match(page, /<span class="nav-label">Call Assistant<\/span>/);
  assert.match(page, /<span class="nav-label">Call Alfred<\/span>/);
  assert.match(page, /data-ref="ACHAT-\d+"/);
  assert.match(page, /data-call-pick /);
  assert.match(page, /data-call-pick-dlg/);
  const list = await get(cookie, '/');
  assert.match(list, /Ask anything…/, 'the Ask box names no one agent');
  // A task on the main agent still names it.
  const main = await tasks.create({ brand: 'SC', title: 'Main works this', brief: 'x', start: false });
  assert.match(await get(cookie, `/t/${main.ref}`), /Message Assistant/);
  // Workspace defaults offer every agent.
  assert.match(await get(cookie, '/admin/new-tasks'), /<option value="agent:\d+">Alfred<\/option>/);

  // Agents page: add, key once, pause, carry on, remove.
  const added = await post(cookie, '/admin/agents/new', { name: 'Jeeves' });
  const html = await added.text();
  assert.equal(added.status, 200);
  assert.match(html, /Instruction for Jeeves/);
  const jeeves = db.prepare("SELECT * FROM agents WHERE name = 'Jeeves'").get();
  assert.ok(hub.added.includes(jeeves.id), 'its connection is defined');
  const token = html.match(/Bearer ([A-Za-z0-9_-]{40,})/)[1];
  assert.equal(agentOfKey(db, token), jeeves.id, 'the instruction carries its own key');
  assert.match(html, /Not connected yet/);
  await post(cookie, `/admin/agents/${alfred.id}/pause`, { on: '1' });
  assert.ok(agentById(db, alfred.id).paused_at);
  assert.match(await get(cookie, '/admin/agents'), /Paused: its tasks wait/);
  await post(cookie, `/admin/agents/${alfred.id}/pause`, { on: '0' });
  assert.equal(agentById(db, alfred.id).paused_at, null);
  const r = await post(cookie, `/admin/agents/${jeeves.id}/remove`, {});
  assert.equal(r.status, 303);
  assert.equal(agentById(db, jeeves.id), null);
  assert.equal(agentOfKey(db, token), null, 'its key goes with it');
});

test('an added agent files work with its own key: the task is its own', async (t) => {
  const ctx = twoAgents();
  const { db, alfred } = ctx;
  const { base } = await serve(t, ctx);
  const key = issueAgentKey(db, alfred.id);
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'task_create', arguments: { brand: 'SC', title: 'Filed by Alfred', brief: 'x', start: false } } }),
  });
  const out = JSON.parse((await res.json()).result.content[0].text);
  assert.equal(getTask(db, out.ref).worker, `agent:${alfred.id}`);
  // The account key still files for the main agent.
  const res2 = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${MCP}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'task_create', arguments: { brand: 'SC', title: 'Filed by the main agent', brief: 'x', start: false } } }),
  });
  assert.equal(getTask(db, JSON.parse((await res2.json()).result.content[0].text).ref).worker, null);
  // A made-up key gets nothing.
  const bad = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer nope' }, body: '{}' });
  assert.equal(bad.status, 401);
});

test('a member uses only the agents ticked for them', async (t) => {
  const ctx = twoAgents();
  const { db, tasks, alfred } = ctx;
  readNamesFrom({ several: () => severalAgents(db) });
  const { login, get, post } = await serve(t, ctx);
  await setOwner(db, 'owner@example.test', PW);
  const rowe = await addPerson(db, { email: 'rowe@example.test', name: 'Rowe', role: 'member', password: PW });
  savePerson(db, rowe, { agents: [alfred.id] });
  const { ref } = await tasks.create({ brand: 'SC', title: "Rowe's job", brief: 'x', owner: 'Rowe', worker: 'Alfred', start: false });
  const cookie = await login('rowe@example.test');
  const page = await get(cookie, `/t/${ref}`);
  const worker = page.match(/<select name="worker">([\s\S]*?)<\/select>/)[1];
  assert.match(worker, />Alfred</);
  assert.doesNotMatch(worker, />Assistant</, 'the main agent is not offered to him');
  const r = await post(cookie, `/t/${ref}/people`, { worker: `agent:${mainAgent(db).id}` });
  assert.equal(r.status, 403);
  assert.equal(getTask(db, ref).worker, `agent:${alfred.id}`);
  // The Ask box answers him through Alfred, and says so: Alfred is the one agent he may use.
  assert.equal(mayUseAgent(db, { id: rowe, role: 'member' }, mainAgent(db).id), false);
  assert.match(await get(cookie, '/'), /Ask Alfred anything/);
});

test("a Call about all your work with another agent rings that agent's own chat", async (t) => {
  const { db, one, two, alfred, tasks } = twoAgents();
  t.after(() => tasks.stop());
  const chat = await tasks.ensureAgentChat(agentById(db, alfred.id));
  assert.equal(chat.ref, `ACHAT-${alfred.id}`);
  assert.equal(chat.status, 'chat');
  assert.equal(chat.worker, `agent:${alfred.id}`);
  assert.ok(two.sessions.some((s) => s.id === chat.session_id) && !one.sessions.some((s) => s.id === chat.session_id));
  assert.equal((await tasks.ensureAgentChat(agentById(db, alfred.id))).id, chat.id, 'made once');
  await tasks.message(chat.ref, 'What is on today?');
  await until(() => two.runs.some((r) => r.sessionId === chat.session_id));
  assert.equal(one.runs.length, 0);
  // It sees the whole group, like the Group chat.
  assert.match(two.runs.at(-1).instructions, /every workspace|whole group|Group/i);
  // The main agent's all-work call is still the Group chat.
  assert.equal((await tasks.ensureAgentChat(mainAgent(db))).ref, 'CHAT-0');
});

test('a conversation two agents held names each turn by its own agent, and the handover reads plainly', async () => {
  const { buildTimeline, toThread, appNudge } = await import('../src/timeline.js');
  const { threadHtml } = await import('../src/views.js');
  const { db, one, two, pool, alfred } = twoAgents();
  const sid = 'ttu-task-two-agents';
  pool.keepHistory(sid);
  await pool.createSession('Shared', { id: sid, agent: alfred.id });
  one.messagesBySession[sid] = [
    { role: 'user', content: 'Check the titles', timestamp: 100 },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'terminal', arguments: '{"command":"curl -s https://example.test"}' } }], timestamp: 101 },
    { role: 'tool', tool_call_id: 'c1', content: 'ok', timestamp: 102 },
    { role: 'assistant', content: 'Two are too long.', timestamp: 103 },
  ];
  two.messagesBySession[sid] = [
    { role: 'user', content: '[TechTeamUp] Tom handed this task to you, Alfred, from Assistant, another agent: you have none of its conversation, so read the task with task_get first.', timestamp: 200 },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'terminal', arguments: '{"command":"curl -s https://example.test/b"}' } }], timestamp: 201 },
    { role: 'tool', tool_call_id: 'c2', content: 'ok', timestamp: 202 },
    { role: 'assistant', content: 'Only one is still too long.', timestamp: 203 },
  ];
  const msgs = await pool.messages(sid);
  assert.deepEqual([...new Set(msgs.map((m) => m.agent_name))], ['Assistant', 'Alfred']);
  const thread = toThread(buildTimeline(msgs));
  const works = thread.filter((x) => x.kind === 'work');
  assert.deepEqual(works.map((w) => w.agent), ['Assistant', 'Alfred'], 'each block of work is its own agent');
  assert.equal(appNudge(two.messagesBySession[sid][0].content), 'Tom handed it from Assistant to Alfred');
  assert.equal(appNudge('[TechTeamUp] Tom handed this task to you, Alfred (Priya was working it).'), 'Tom handed it from Priya to Alfred');
  const html = threadHtml(buildTimeline(msgs), { actor: 'Alfred' });
  assert.match(html, /<b>Assistant worked/);
  assert.match(html, /<b>Alfred worked/);
  assert.match(html, /Tom handed it from Assistant to Alfred/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM agent_sessions WHERE session_id = ?').get(sid).n, 2);
});

test('a task waiting on its paused agent says so in the run line, not "all work is on hold"', async (t) => {
  const db = openDb(':memory:');
  importSeed(db, seed);
  const one = fakeAgent();
  const two = otherAgent('alfred');
  const pool = createAgentPool({ db, main: one, mainId: mainAgent(db).id, log: quiet });
  const alfred = addAgent(db, { name: 'Alfred', kind: 'hermes' });
  connect(db, alfred);
  pool.setAgent(alfred.id, two);
  const tasks = settling(createTaskService({ db, adapter: pool, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10, slotsOn: true }));
  t.after(() => tasks.stop());
  const b = await tasks.create({ brand: 'SC', title: 'Waits for Alfred', brief: 'x', worker: 'Alfred', start: false });
  pauseAgent(db, alfred.id, true);
  void tasks.message(b.ref, 'Go when you can');
  const id = getTask(db, b.ref).id;
  await until(() => tasks.slots.placeOf(id));
  const place = tasks.slots.placeOf(id);
  assert.equal(place.allHeld, true);
  assert.equal(place.heldBy, 'Alfred is paused');
  assert.equal(two.runs.length, 0);
  const { lineText } = await import('../src/views.js');
  assert.equal(lineText(place), 'Waiting: Alfred is paused');
  pauseAgent(db, alfred.id, false);
  tasks.slots.pump();
  await until(() => two.runs.length === 1, 8000);
});
