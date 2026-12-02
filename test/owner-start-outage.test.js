import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask, openDb, importSeed } from '../src/db.js';
import { createHermes } from '../src/agents/hermes/client.js';
import { createTaskService } from '../src/tasks.js';
import { quiet, seed, until, settling } from './helpers.js';

// When Hermes restarts for, say, 16 minutes, the owner's message on a task used to wait only
// the client's five transport retries (~62s), then the task went to Needs you with
// "could not start on your message: ... aborted due to timeout" and the message sat in the queue
// with nothing to start it. The owner's own words must wait out an outage like quick asks do.

const FAST = { retryBaseMs: 5, busyMaxMs: 20, busyTickMs: 5 };

// Hermes' HTTP API: unreachable (connection refused, or a 503 from the proxy) while `down` says so.
function fakeApi({ down = () => false, as = 'refused' } = {}) {
  const posts = [];
  let n = 0;
  const json = (status, body) => new Response(JSON.stringify(body), { status });
  const fetchImpl = async (url, opts = {}) => {
    const p = new URL(url).pathname;
    const method = opts.method || 'GET';
    if (p === '/v1/runs' && method === 'POST') {
      if (down()) {
        if (as === '503') return json(503, { error: 'Gateway starting' });
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' } });
      }
      posts.push(JSON.parse(opts.body).session_id);
      return json(200, { run_id: `run_${posts.length}` });
    }
    if (p === '/api/sessions' && method === 'POST') return json(200, { session: { id: `api_${++n}` } });
    if (p.startsWith('/v1/runs/') && p.endsWith('/events')) return new Response('', { status: 200 });
    if (p.startsWith('/v1/runs/')) return json(200, { status: 'completed', output: 'ok' });
    return json(200, {});
  };
  return { fetchImpl, posts };
}

test('an owner start outlasts an outage longer than the old retry budget, and starts once', { timeout: 10000 }, async () => {
  for (const as of ['refused', '503']) {
    let failures = 8; // more than the old five retries
    const api = fakeApi({ down: () => failures-- > 0, as });
    const adapter = createHermes({ url: 'http://hermes.test', key: 'k', fetchImpl: api.fetchImpl, log: quiet, ...FAST });
    let waits = 0;
    const id = await adapter.startRun({ input: 'o', sessionId: 'owner', priority: 'owner', onWait: () => waits++ });
    assert.equal(id, 'run_1');
    assert.deepEqual(api.posts, ['owner']);
    assert.equal(waits, 1, 'the caller hears once that the start is waiting, so it can answer "queued"');
  }
});

// Work starts wait out an outage too (test/work-outage.test.js).
test('a background start keeps its short budget during an outage', { timeout: 5000 }, async () => {
  const api = fakeApi({ down: () => true });
  const adapter = createHermes({ url: 'http://hermes.test', key: 'k', fetchImpl: api.fetchImpl, log: quiet, ...FAST });
  await assert.rejects(adapter.startRun({ input: 'b', sessionId: 'bg', priority: 'background' }), /fetch failed|limit/);
  assert.equal(api.posts.length, 0);
});

test('a waiting owner start ends when its signal aborts (app stopping)', { timeout: 5000 }, async () => {
  const api = fakeApi({ down: () => true });
  const adapter = createHermes({ url: 'http://hermes.test', key: 'k', fetchImpl: api.fetchImpl, log: quiet, ...FAST });
  const stop = new AbortController();
  const p = adapter.startRun({ input: 'o', sessionId: 'owner', priority: 'owner', signal: stop.signal });
  await new Promise((r) => setTimeout(r, 100));
  stop.abort();
  await assert.rejects(p, (e) => e.name === 'AbortError');
  assert.equal(api.posts.length, 0);
});

test("the owner's message on a task waits through a Hermes outage: no Needs you error, and it starts when Hermes is back", { timeout: 5000 }, async (t) => {
  const db = openDb(':memory:');
  importSeed(db, seed);
  let down = false;
  const api = fakeApi({ down: () => down });
  const adapter = createHermes({ url: 'http://hermes.test', key: 'k', fetchImpl: api.fetchImpl, log: quiet, ...FAST });
  const errors = [];
  const tasks = createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: { log() {}, error: (m) => errors.push(m) }, pollMs: 10, quickMs: 50 });
  settling(tasks);
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', tags: ['Content'], title: 'T', brief: 'b', start: false });
  down = true;
  const r = await tasks.message('SC-1', 'Can you check over this?');
  assert.equal(r.queued, true);
  await new Promise((res) => setTimeout(res, 300)); // well past the old ~5 retries at this speed
  assert.equal(getTask(db, 'SC-1').status, 'working');
  assert.equal(getTask(db, 'SC-1').needs, '');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM queued').get().n, 1);
  down = false;
  await until(() => db.prepare('SELECT COUNT(*) n FROM queued').get().n === 0, 4000);
  assert.equal(api.posts.length, 1);
  const run = db.prepare("SELECT kind, input FROM task_runs WHERE kind = 'message'").get();
  assert.equal(run.input, 'Can you check over this?');
  assert.deepEqual(errors.filter((m) => /start failed/.test(m)), []);
});

test('a resume during a Hermes outage answers at once, waits it out and carries on: no Needs you', { timeout: 8000 }, async (t) => {
  const db = openDb(':memory:');
  importSeed(db, seed);
  let down = false;
  const api = fakeApi({ down: () => down });
  const adapter = createHermes({ url: 'http://hermes.test', key: 'k', fetchImpl: api.fetchImpl, log: quiet, ...FAST });
  const tasks = createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: { log() {}, error() {} }, pollMs: 10, quickMs: 50 });
  settling(tasks);
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', tags: ['Content'], title: 'T', brief: 'b' });
  await until(() => !tasks.activeRun(getTask(db, 'SC-1').id), 4000);
  const keep = setInterval(() => {}, 20); // the pause's own timer is unref'd
  t.after(() => clearInterval(keep));
  tasks.pause('SC-1', { note: 'hold' });
  await new Promise((res) => setTimeout(res, 500)); // the pause has finished stopping things
  await until(() => !tasks.activeRun(getTask(db, 'SC-1').id), 4000);
  const before = api.posts.length;
  down = true;
  const started = Date.now();
  await tasks.resumeTask('SC-1');
  assert.ok(Date.now() - started < 1000, 'Resume answers while Hermes is down');
  await new Promise((res) => setTimeout(res, 300)); // well past the five work retries at this speed
  assert.equal(getTask(db, 'SC-1').status, 'working');
  assert.equal(getTask(db, 'SC-1').needs, '');
  down = false;
  await until(() => api.posts.length > before, 4000);
  assert.ok(db.prepare("SELECT 1 FROM task_runs WHERE kind IN ('resume', 'start')").get(), 'the task carried on once Hermes was back');
});
