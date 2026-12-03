// The agent adapter contract (https://techteamup.com/docs/agent-adapters/): what every adapter must have, what each
// capability turns on, the Hermes adapter keeping to it, and an agent with only the required
// methods running a task end to end with every extra off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CAPABILITIES, REQUIRED, defineAgent } from '../src/agents/contract.js';
import { ADAPTERS, createAgent, describeAgent } from '../src/agents/index.js';
import { jobIdFromSession } from '../src/agents/hermes/index.js';
import { isSessionGone } from '../src/agents/shared.js';
import { importSeed, openDb, getTask } from '../src/db.js';
import { createTaskService } from '../src/tasks.js';
import { createLabeller } from '../src/labeller.js';
import { createCronSync } from '../src/cronsync.js';
import { seed, quiet, settling, until, tick, WAIT } from './helpers.js';

const noop = async () => {};
const core = () => Object.fromEntries(Object.keys(REQUIRED).map((m) => [m, noop]));

test('an adapter must have every required method, an id and a name', () => {
  assert.throws(() => defineAgent(null), /object of functions/);
  assert.throws(() => defineAgent({ name: 'X', ...core() }), /needs an id/);
  assert.throws(() => defineAgent({ id: 'Bad Id', name: 'X', ...core() }), /needs an id/);
  assert.throws(() => defineAgent({ id: 'x', ...core() }), /needs a name/);
  const { streamRun, stopRun, ...rest } = core();
  assert.throws(() => defineAgent({ id: 'x', name: 'X', ...rest }), /The X adapter is missing streamRun, stopRun/);
  assert.ok(streamRun && stopRun);
  const a = defineAgent({ id: 'x', name: 'X', ...core() });
  assert.deepEqual([...a.capabilities], []);
  assert.equal(a.can('steer'), false);
  assert.throws(() => a.can('teleport'), /No capability called teleport/);
});

test('a capability is all its methods or none: half of one is refused by name', () => {
  assert.throws(() => defineAgent({ id: 'x', name: 'X', ...core(), pauseJob: noop }), /has pauseJob but not resumeJob: the jobControl capability needs all of pauseJob, resumeJob/);
  assert.throws(() => defineAgent({ id: 'x', name: 'X', ...core(), jobRuns: noop }), /jobRuns capability needs all of jobRuns, jobOfSession/);
  const a = defineAgent({ id: 'x', name: 'X', ...core(), pauseJob: noop, resumeJob: noop, steerRun: noop });
  assert.deepEqual([...a.capabilities].sort(), ['jobControl', 'steer']);
});

test('every capability names what it turns on and what happens without it', () => {
  for (const [cap, c] of Object.entries(CAPABILITIES)) {
    assert.ok(c.methods.length, cap);
    assert.ok(c.gives.length > 20, `${cap} gives`);
    assert.ok(c.without.length > 10, `${cap} without`);
  }
  // No method belongs to two capabilities, and none is also required.
  const all = Object.values(CAPABILITIES).flatMap((c) => c.methods);
  assert.equal(new Set(all).size, all.length);
  assert.ok(all.every((m) => !(m in REQUIRED)));
});

test('methods of a capability an adapter lacks are never exposed; quick reads come from messages()', async () => {
  const msgs = [{ role: 'user', content: 'a', timestamp: 1 }, { role: 'assistant', content: 'b', timestamp: 2 }, { role: 'assistant', content: 'c', timestamp: 3 }];
  const a = defineAgent({ id: 'x', name: 'X', ...core(), messages: async () => msgs });
  assert.equal(a.steerRun, undefined);
  assert.equal(a.jobs, undefined);
  assert.equal(typeof a.runEnded, 'function');
  assert.deepEqual(await a.lastMessage('s'), msgs[2]);
  assert.deepEqual((await a.recentMessages('s', 2)).map((m) => m.content), ['c', 'b']);
});

test('the Hermes adapter keeps to the contract and offers every capability', () => {
  const a = createAgent({ AGENT_URL: 'http://hermes.test', AGENT_KEY: 'k' });
  assert.equal(a.id, 'hermes');
  assert.equal(a.name, 'Hermes');
  assert.deepEqual([...a.capabilities].sort(), Object.keys(CAPABILITIES).sort());
  for (const m of Object.keys(REQUIRED)) assert.equal(typeof a[m], 'function', m);
  assert.match(describeAgent(a), /^agent: Hermes \(hermes\); on: steer, fork, .*jobRuns$/);
  assert.deepEqual(Object.keys(ADAPTERS), ['hermes', 'openclaw', 'claude-code', 'codex', 'opencode']);
});

test('settings: AGENT picks the adapter; earlier installs\' HERMES_API_URL/KEY still work; a missing one says which', () => {
  assert.equal(createAgent({ HERMES_API_URL: 'http://hermes.test', HERMES_API_KEY: 'k' }).id, 'hermes');
  assert.equal(createAgent({ AGENT: 'Hermes', AGENT_URL: 'http://h', AGENT_KEY: 'k' }).id, 'hermes');
  assert.throws(() => createAgent({ AGENT_KEY: 'k' }), /AGENT_URL \(the Hermes API server address/);
  assert.throws(() => createAgent({ AGENT_URL: 'http://h' }), /AGENT_KEY/);
  assert.throws(() => createAgent({ AGENT: 'nope' }), /AGENT=nope: there is no adapter by that name \(known: hermes, openclaw, claude-code, codex, opencode\)/);
});

test('the Hermes adapter reads job runs with the job each ran for, and marks a deleted session gone', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('/api/sessions?source=cron')) return new Response(JSON.stringify({ data: [{ id: 'cron_00000000abcd_20261202_090000' }, { id: 'local-9f' }], has_more: false }), { status: 200 });
    return new Response('{"error":{"code":"session_not_found"}}', { status: 404 });
  };
  const a = createAgent({ AGENT_URL: 'http://hermes.test', AGENT_KEY: 'k' }, { fetchImpl, log: quiet });
  const page = await a.jobRuns(10, 0);
  assert.deepEqual(page.data.map((s) => s.job_id), ['00000000abcd', null]);
  assert.equal(a.jobOfSession('cron_00000000abcd_20261202_090000'), jobIdFromSession('cron_00000000abcd_20261202_090000'));
  const e = await a.session('ttu-task-gone').catch((x) => x);
  assert.equal(e.gone, true);
  assert.equal(isSessionGone(e), true);
  assert.equal(isSessionGone(Object.assign(new Error('Hermes GET /x -> 404: not found'), { status: 404 })), false, 'any other 404 is still a fault');
});

// An agent with only the required methods: sessions, runs that finish when told, a stored
// conversation. No steer, fork, labels, jobs, restarts, subagents, quick reads.
function bareAgent() {
  const state = { sessions: [], runs: [], status: {}, said: {}, stops: [] };
  const impl = {
    id: 'bare',
    name: 'Bare',
    async createSession(title, { id = null } = {}) {
      const sid = id || `s${state.sessions.length + 1}`;
      if (!state.sessions.some((s) => s.id === sid)) state.sessions.push({ id: sid, title });
      return sid;
    },
    async startRun({ input, sessionId, instructions }) {
      const id = `run_${state.runs.length + 1}`;
      state.runs.push({ id, input, sessionId, instructions });
      state.status[id] = { status: 'running' };
      (state.said[sessionId] ||= []).push({ role: 'user', content: input, timestamp: Date.now() / 1000 });
      return id;
    },
    async getRun(id) {
      return state.status[id];
    },
    streamRun(id, onEvent, signal) {
      return new Promise((resolve) => signal.addEventListener('abort', resolve));
    },
    async stopRun(id) {
      state.stops.push(id);
      state.status[id] = { status: 'cancelled' };
    },
    async messages(sessionId) {
      return state.said[sessionId] || [];
    },
  };
  return { state, adapter: defineAgent(impl) };
}

function bareSetup() {
  const db = openDb(':memory:');
  importSeed(db, seed);
  const { state, adapter } = bareAgent();
  const tasks = settling(createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10 }));
  return { db, state, adapter, tasks };
}

test('a bare agent runs a task end to end: session, first run, its words, the run ending, the next turn', async (t) => {
  const { db, state, adapter, tasks } = bareSetup();
  t.after(() => tasks.stop());
  assert.deepEqual([...adapter.capabilities], []);
  const r = await tasks.create({ brand: 'SC', project: 'Content', title: 'Check prices', brief: 'Please check prices' });
  const task = getTask(db, r.ref);
  assert.equal(state.sessions[0].id, task.session_id);
  assert.equal(state.runs.length, 1);
  assert.equal(state.runs[0].input, 'Please check prices');
  assert.match(state.runs[0].instructions, /Check prices/);
  // The conversation reads back through the derived quick reads.
  assert.equal((await adapter.lastMessage(task.session_id)).content, 'Please check prices');
  // The run ends; a message afterwards starts the next turn in the same session.
  tasks.update(r.ref, { status: 'waiting', ...WAIT() });
  state.status.run_1 = { status: 'completed' };
  await until(() => db.prepare("SELECT status FROM task_runs WHERE run_id = 'run_1'").get().status === 'completed');
  await tasks.message(r.ref, 'and the delivery cost');
  await until(() => state.runs.length === 2);
  assert.equal(state.runs[1].sessionId, task.session_id);
  assert.equal(state.runs[1].input, 'and the delivery cost');
});

test('without steer, Send now waits for the going turn and goes as the next one (never two turns at once)', async (t) => {
  const { db, state, tasks } = bareSetup();
  t.after(() => tasks.stop());
  const r = await tasks.create({ brand: 'SC', project: 'Content', title: 'T', brief: 'start' });
  assert.equal((await tasks.message(r.ref, 'urgent words')).queued, true);
  const id = tasks.queuedFor(getTask(db, r.ref).id)[0].id;
  const out = await tasks.sendQueuedNow(r.ref, id);
  assert.equal(out.steered, false);
  await tick(80);
  assert.equal(state.runs.length, 1, 'no second turn while the first is going');
  tasks.update(r.ref, { status: 'waiting', ...WAIT() });
  state.status.run_1 = { status: 'completed' };
  await until(() => state.runs.length === 2);
  assert.equal(state.runs[1].input, 'urgent words');
});

test('without labels the labeller asks for nothing; without job runs the routine sync reads none', async () => {
  const { db, adapter } = bareSetup();
  const labeller = createLabeller({ db, adapter, log: quiet });
  assert.equal(labeller.request('s1', 'ctx'), false);
  const cron = createCronSync({ db, adapter: { ...adapter, jobs: async () => [] }, log: quiet });
  assert.deepEqual(await cron.syncRuns(), { seen: 0 });
});
