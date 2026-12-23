import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAsk } from '../src/ask.js';
import { getTask, openDb, importSeed } from '../src/db.js';
import { createHermes } from '../src/agents/hermes/client.js';
import { createLabeller } from '../src/labeller.js';
import { createTaskService } from '../src/tasks.js';
import { fakeAgent, quiet, seed, setup, until, settling } from './helpers.js';

// Hermes' API server takes at most 10 runs at once and refuses more with
// 429 "Too many concurrent runs (max 10)". A busy spell (many working tasks plus a
// restart resuming runs) kept it full for longer than the client's old five retries (~62s): the
// owner's quick ask ended "the assistant could not take this just now" and task_create returned an error.

const FAST = { retryBaseMs: 5, busyMaxMs: 20, busyTickMs: 5 };

// A stand-in for the Hermes HTTP API: refuses new runs with 429 while `full` says so.
function fakeApi({ full = () => false, answer = 'Tuesday.' } = {}) {
  const posts = [];
  const seen = [];
  let n = 0;
  const json = (status, body) => new Response(JSON.stringify(body), { status });
  const fetchImpl = async (url, opts = {}) => {
    const p = new URL(url).pathname;
    const method = opts.method || 'GET';
    seen.push(`${method} ${p}`);
    if (p === '/api/sessions' && method === 'POST') return json(200, { session: { id: `api_${++n}` } });
    if (p === '/v1/runs' && method === 'POST') {
      if (full()) return json(429, { error: 'Too many concurrent runs (max 10)' });
      const body = JSON.parse(opts.body);
      posts.push(body.session_id);
      return json(200, { run_id: `run_${posts.length}` });
    }
    if (p.startsWith('/v1/runs/')) return json(200, { status: 'completed', output: answer });
    if (p === '/v1/chat/completions') return json(200, { choices: [{ message: { content: 'labels' } }] });
    if (method === 'DELETE') return json(200, {});
    return json(404, { error: 'not found' });
  };
  return { fetchImpl, posts, seen };
}

test('an owner ask is not lost when Hermes stays full past the old retry budget: it waits and is taken', { timeout: 5000 }, async () => {
  const db = openDb(':memory:');
  importSeed(db, seed);
  let refusals = 12; // more than the old five retries
  const api = fakeApi({ full: () => refusals-- > 0 });
  const adapter = createHermes({ url: 'http://hermes.test', key: 'k', fetchImpl: api.fetchImpl, log: quiet, ...FAST });
  const errors = [];
  const filed = [];
  const ask = createAsk({ db, adapter, tasks: { fileAsk: async (a) => (filed.push(a.text), 'SC-1') }, baseUrl: 'https://app.test', log: { log() {}, error: (m) => errors.push(m) }, pollMs: 5 });
  const id = ask.start('What day is it?');
  assert.equal(ask.get(id).status, 'running');
  await until(() => ask.get(id).status !== 'running', 4000);
  assert.equal(ask.get(id).status, 'done');
  assert.deepEqual(filed, ['What day is it?']);
  assert.deepEqual(errors, []);
});

test("when a slot frees, the owner's words start before other waiting work", { timeout: 5000 }, async () => {
  let full = true;
  const api = fakeApi({ full: () => full });
  const adapter = createHermes({ url: 'http://hermes.test', key: 'k', fetchImpl: api.fetchImpl, log: quiet, ...FAST });
  const order = [];
  const work = adapter.startRun({ input: 'w', sessionId: 'work', priority: 'work' }).then(() => order.push('work'));
  await until(() => api.seen.filter((s) => s === 'POST /v1/runs').length >= 1);
  const owner = adapter.startRun({ input: 'o', sessionId: 'owner', priority: 'owner' }).then(() => order.push('owner'));
  await new Promise((r) => setTimeout(r, 30));
  full = false;
  await Promise.all([work, owner]);
  assert.deepEqual(api.posts, ['owner', 'work']);
  assert.deepEqual(order, ['owner', 'work']);
});

test('background calls (step labels, reviews) give way while owner work waits, without asking Hermes', { timeout: 5000 }, async () => {
  let full = true;
  const api = fakeApi({ full: () => full });
  const adapter = createHermes({ url: 'http://hermes.test', key: 'k', fetchImpl: api.fetchImpl, log: quiet, ...FAST });
  const owner = adapter.startRun({ input: 'o', sessionId: 'owner', priority: 'owner' });
  await until(() => adapter.gate.state().waiting === 1);
  await assert.rejects(adapter.complete('sys', 'label these'), (e) => e.busy === true && e.status === 429);
  await assert.rejects(adapter.startRun({ input: 'r', sessionId: 'review', priority: 'background' }), (e) => e.busy === true);
  assert.equal(api.seen.filter((s) => s === 'POST /v1/chat/completions').length, 0);
  assert.equal(api.posts.length, 0);
  full = false;
  await owner;
  assert.deepEqual(api.posts, ['owner']);
  // Nothing waiting any more: background work goes ahead again.
  assert.equal(await adapter.complete('sys', 'label these'), 'labels');
});

test('task_create with start=true succeeds when Hermes is full; the run starts when a slot frees, even after a restart', { timeout: 5000 }, async () => {
  const db = openDb(':memory:');
  importSeed(db, seed);
  const adapter = fakeAgent();
  const start = adapter.startRun.bind(adapter);
  let release;
  const freed = new Promise((r) => (release = r));
  adapter.startRun = async (a) => {
    a.onWait?.();
    await freed;
    // The real client never posts a waiting start once its process has stopped.
    if (a.signal?.aborted) throw new DOMException('stopped', 'AbortError');
    return start(a);
  };
  const tasks = createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10 });
  settling(tasks);
  const t0 = Date.now();
  const r = await tasks.create({ brand: 'SC', tags: ['Content'], title: 'Reply to reviews', brief: 'do it' });
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(r.ref, 'SC-1');
  // Answered as soon as it is saved: the first run waits for its slot in the background.
  assert.equal(r.started, undefined);
  assert.equal(getTask(db, 'SC-1').start_pending, 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM task_runs').get().n, 0);

  // The app restarts while the start is still waiting: the new process starts it.
  tasks.stop();
  const hermes2 = fakeAgent();
  const tasks2 = createTaskService({ db, adapter: hermes2, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10 });
  settling(tasks2);
  tasks2.resume();
  await until(() => hermes2.runs.length === 1);
  assert.equal(hermes2.runs[0].input, 'do it');
  await until(() => db.prepare('SELECT COUNT(*) n FROM task_runs').get().n === 1);
  assert.equal(getTask(db, 'SC-1').status, 'working');
  // The first process's waiting start, if it ever got a slot, must not start a second run.
  release();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(adapter.runs.length, 0);
  tasks2.stop();
});

test('an owner message still queued when the app restarted is started on start-up', async (t) => {
  const { db, tasks } = setup();
  await tasks.create({ brand: 'SC', tags: ['Content'], title: 'T', brief: 'b', start: false });
  db.prepare('INSERT INTO queued (task_id, text, created_at) VALUES (?, ?, ?)').run(getTask(db, 'SC-1').id, 'please also do this', Date.now());
  tasks.stop();
  const hermes2 = fakeAgent();
  const tasks2 = createTaskService({ db, adapter: hermes2, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10 });
  settling(tasks2);
  t.after(() => tasks2.stop());
  tasks2.resume();
  await until(() => hermes2.runs.length === 1);
  assert.equal(hermes2.runs[0].input, 'please also do this');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM queued').get().n, 0);
});

test('the labeller backs off quietly when Hermes is full and labels the run once there is room', { timeout: 5000 }, async () => {
  const db = openDb(':memory:');
  const errors = [];
  const msgs = [{ role: 'user', content: 'go' }, { role: 'assistant', content: '', tool_calls: JSON.stringify([{ id: 'c0', function: { name: 'terminal', arguments: '{}' } }]) }, { role: 'tool', tool_call_id: 'c0', content: 'ok' }];
  let busy = 2;
  const adapter = {
    messages: async () => msgs,
    complete: async () => {
      if (busy-- > 0) {
        const e = new Error('Hermes POST /v1/chat/completions -> 429: Too many concurrent runs (max 10)');
        e.status = 429;
        throw e;
      }
      return JSON.stringify({ steps: [{ from: 0, to: 0, label: 'Checked the server' }] });
    },
  };
  const labeller = createLabeller({ db, adapter, log: { log() {}, error: (m) => errors.push(m) }, backoffMs: 10 });
  assert.equal(labeller.request('s1', 'Task', {}), true);
  await until(() => labeller.stored('s1').length === 1, 2000);
  assert.equal(labeller.stored('s1')[0].label, 'Checked the server');
  assert.deepEqual(errors, []);
});
