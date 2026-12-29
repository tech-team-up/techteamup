import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask, openDb, importSeed } from '../src/db.js';
import { createHermes } from '../src/agents/hermes/client.js';
import { createTaskService } from '../src/tasks.js';
import { quiet, seed, until, settling } from './helpers.js';

// When the Hermes gateway drains before a restart it answers every new run with 503
// gateway_draining. A task's follow-up turn (work priority) used to give up after five quick
// retries and the task went to Needs you with "run failed: ... 503 ... gateway_draining", and the
// turn it needed was lost. A Hermes outage or drain must be waited out by the app's own work too
// (behind the owner's), survive an app restart, and never become an owner question.

const FAST = { retryBaseMs: 5, busyMaxMs: 20, busyTickMs: 5 };
const DRAIN = { error: { message: 'Gateway is draining existing work; retry shortly.', code: 'gateway_draining' } };

// Hermes' HTTP API: draining (503), refusing connections or timing out while `down` says so.
function fakeApi({ down = () => false, as = '503', runStatus = () => 'completed', reject = () => null } = {}) {
  const posts = [];
  const keys = [];
  let n = 0;
  const json = (status, body) => new Response(JSON.stringify(body), { status });
  const fetchImpl = async (url, opts = {}) => {
    const p = new URL(url).pathname;
    const method = opts.method || 'GET';
    if (p === '/v1/runs' && method === 'POST') {
      if (down()) {
        if (as === '503') return json(503, DRAIN);
        if (as === '502' || as === '504') return json(Number(as), { error: 'bad gateway' });
        if (as === 'timeout') throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' } });
      }
      const body = JSON.parse(opts.body);
      const no = reject(body);
      if (no) return json(no.status, no.body);
      posts.push({ session: body.session_id, input: body.input });
      keys.push(opts.headers['Idempotency-Key']);
      return json(200, { run_id: `run_${posts.length}` });
    }
    if (p === '/api/sessions' && method === 'POST') return json(200, { session: { id: `api_${++n}` } });
    if (p.startsWith('/v1/runs/') && p.endsWith('/events')) return new Response('', { status: 200 });
    if (p.startsWith('/v1/runs/')) return json(200, { status: runStatus(p.split('/')[3]), output: 'ok' });
    return json(200, {});
  };
  return { fetchImpl, posts, keys };
}

test('a work start waits out a long drain (503, 502, 504, refused, timeout) and starts once', { timeout: 10000 }, async () => {
  for (const as of ['503', '502', '504', 'refused', 'timeout']) {
    let failures = 12; // well past the old five retries
    const api = fakeApi({ down: () => failures-- > 0, as });
    const adapter = createHermes({ url: 'http://hermes.test', key: 'k', fetchImpl: api.fetchImpl, log: quiet, ...FAST });
    const id = await adapter.startRun({ input: 'w', sessionId: 'work', priority: 'work', idempotencyKey: 'k1' });
    assert.equal(id, 'run_1', as);
    assert.equal(api.posts.length, 1, as);
    assert.deepEqual([...new Set(api.keys)], ['k1'], 'every try reuses one key');
  }
});

test('a background start is still refused at once during a drain (the sweep tries again)', { timeout: 5000 }, async () => {
  const api = fakeApi({ down: () => true });
  const adapter = createHermes({ url: 'http://hermes.test', key: 'k', fetchImpl: api.fetchImpl, log: quiet, ...FAST });
  await assert.rejects(adapter.startRun({ input: 'b', sessionId: 'bg', priority: 'background' }), /503|busy|limit/);
  assert.equal(api.posts.length, 0);
});

test('a genuine refusal (not an outage) still ends a work start', { timeout: 5000 }, async () => {
  const api = fakeApi({ reject: () => ({ status: 400, body: { error: 'bad input' } }) });
  const adapter = createHermes({ url: 'http://hermes.test', key: 'k', fetchImpl: api.fetchImpl, log: quiet, ...FAST });
  await assert.rejects(adapter.startRun({ input: 'w', sessionId: 'work', priority: 'work' }), /400/);
});

test('when Hermes comes back, the owner start waiting out the outage goes before work', { timeout: 8000 }, async () => {
  let down = true;
  const api = fakeApi({ down: () => down });
  const adapter = createHermes({ url: 'http://hermes.test', key: 'k', fetchImpl: api.fetchImpl, log: quiet, ...FAST });
  const work = adapter.startRun({ input: 'w', sessionId: 'work', priority: 'work' });
  await new Promise((r) => setTimeout(r, 30));
  const owner = adapter.startRun({ input: 'o', sessionId: 'owner', priority: 'owner' });
  await new Promise((r) => setTimeout(r, 100));
  down = false;
  await Promise.all([work, owner]);
  assert.deepEqual(api.posts.map((p) => p.session), ['owner', 'work']);
});

function service(api, { db = openDb(':memory:'), errors = [], fresh = true } = {}) {
  if (fresh) importSeed(db, seed);
  const adapter = createHermes({ url: 'http://hermes.test', key: 'k', fetchImpl: api.fetchImpl, log: quiet, ...FAST });
  const tasks = createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: { log() {}, error: (m) => errors.push(m) }, pollMs: 10, quickMs: 50 });
  settling(tasks);
  return { db, tasks, adapter };
}

test("a task's follow-up turn during a gateway drain: stays Working, no Needs you, starts when Hermes is back", { timeout: 8000 }, async (t) => {
  let down = false;
  const status = {};
  const api = fakeApi({ down: () => down, runStatus: (id) => status[id] || 'running' });
  const errors = [];
  const { db, tasks } = service(api, { errors });
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', tags: ['Content'], title: 'T', brief: 'b' });
  await until(() => api.posts.length === 1, 4000);
  // The turn ends with the task still Working while Hermes drains: the app owes it a nudge.
  down = true;
  status.run_1 = 'completed';
  await new Promise((r) => setTimeout(r, 400)); // well past the old five work retries at this speed
  const mid = getTask(db, 'SC-1');
  assert.equal(mid.status, 'working');
  assert.equal(mid.needs, '');
  assert.ok(db.prepare("SELECT turn_pending FROM tasks WHERE ref = 'SC-1'").get().turn_pending, 'the waiting turn is written down');
  down = false;
  await until(() => api.posts.length === 2, 4000);
  assert.match(String(api.posts[1].input), /still marked Working/);
  assert.equal(getTask(db, 'SC-1').status, 'working');
  assert.equal(getTask(db, 'SC-1').needs, '');
  assert.equal(db.prepare("SELECT turn_pending FROM tasks WHERE ref = 'SC-1'").get().turn_pending, null);
  assert.deepEqual(errors.filter((m) => /start failed|run failed/.test(m)), []);
});

test('a turn waiting out a drain survives an app restart and starts once, with the same key', { timeout: 8000 }, async (t) => {
  let down = false;
  const status = {};
  const api = fakeApi({ down: () => down, runStatus: (id) => status[id] || 'running' });
  const db = openDb(':memory:');
  const first = service(api, { db });
  await first.tasks.create({ brand: 'SC', tags: ['Content'], title: 'T', brief: 'b' });
  await until(() => api.posts.length === 1, 4000);
  down = true;
  status.run_1 = 'completed';
  await until(() => db.prepare("SELECT turn_pending FROM tasks WHERE ref = 'SC-1'").get().turn_pending, 4000);
  first.tasks.stop(); // the release restart comes while it waits
  const pending = JSON.parse(db.prepare("SELECT turn_pending FROM tasks WHERE ref = 'SC-1'").get().turn_pending);
  assert.equal(pending.kind, 'nudge');
  const second = service(api, { db, fresh: false });
  t.after(() => second.tasks.stop());
  second.tasks.resume();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(api.posts.length, 1);
  down = false;
  await until(() => api.posts.length === 2, 4000);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(api.posts.length, 2, 'started once');
  assert.equal(api.keys[1], pending.key, 'the restarted wait reuses the written-down key');
  assert.equal(getTask(db, 'SC-1').status, 'working');
  assert.equal(getTask(db, 'SC-1').needs, '');
  assert.equal(db.prepare("SELECT kind FROM task_runs WHERE run_id = 'run_2'").get().kind, 'nudge');
});

test('a genuine refusal of a follow-up turn still goes to the owner', { timeout: 8000 }, async (t) => {
  const status = {};
  let refuse = false;
  const api = fakeApi({ runStatus: (id) => status[id] || 'running', reject: () => (refuse ? { status: 400, body: { error: 'session is invalid' } } : null) });
  const { db, tasks } = service(api);
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', tags: ['Content'], title: 'T', brief: 'b' });
  await until(() => api.posts.length === 1, 4000);
  refuse = true;
  status.run_1 = 'completed';
  await until(() => getTask(db, 'SC-1').status === 'needs_you', 4000);
  assert.match(getTask(db, 'SC-1').needs, /400/);
  assert.equal(db.prepare("SELECT turn_pending FROM tasks WHERE ref = 'SC-1'").get().turn_pending, null);
});

test("the owner's message during a drain takes the waiting turn's place: one run, their words, no Needs you", { timeout: 8000 }, async (t) => {
  let down = false;
  const status = {};
  const api = fakeApi({ down: () => down, runStatus: (id) => status[id] || 'running' });
  const { db, tasks } = service(api);
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', tags: ['Content'], title: 'T', brief: 'b' });
  await until(() => api.posts.length === 1, 4000);
  down = true;
  status.run_1 = 'completed';
  await until(() => db.prepare("SELECT turn_pending FROM tasks WHERE ref = 'SC-1'").get().turn_pending, 4000);
  const r = await tasks.message('SC-1', 'How is it going?');
  assert.equal(r.queued, true);
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(db.prepare("SELECT turn_pending FROM tasks WHERE ref = 'SC-1'").get().turn_pending, null);
  down = false;
  await until(() => api.posts.length === 2, 4000);
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(api.posts.length, 2);
  assert.equal(api.posts[1].input, 'How is it going?');
  assert.equal(getTask(db, 'SC-1').needs, '');
});

test('a pause during a drain ends the waiting turn: nothing starts when Hermes is back', { timeout: 8000 }, async (t) => {
  let down = false;
  const status = {};
  const api = fakeApi({ down: () => down, runStatus: (id) => status[id] || 'running' });
  const { db, tasks } = service(api);
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', tags: ['Content'], title: 'T', brief: 'b' });
  await until(() => api.posts.length === 1, 4000);
  down = true;
  status.run_1 = 'completed';
  await until(() => db.prepare("SELECT turn_pending FROM tasks WHERE ref = 'SC-1'").get().turn_pending, 4000);
  const keep = setInterval(() => {}, 20);
  t.after(() => clearInterval(keep));
  tasks.pause('SC-1', { note: 'hold' });
  await new Promise((res) => setTimeout(res, 100));
  down = false;
  await new Promise((res) => setTimeout(res, 500));
  assert.ok(!api.posts.slice(1).some((p) => /still marked Working/.test(String(p.input))), 'the nudge never started');
  assert.notEqual(getTask(db, 'SC-1').status, 'needs_you');
});

test("a background review refused by an outage already reported adds no error of its own; one refused for another reason does", { timeout: 8000 }, async (t) => {
  const errors = [];
  const log = { log() {}, error: (m) => errors.push(m) };
  const db = openDb(':memory:');
  importSeed(db, seed);
  let down = false;
  let no = null;
  const api = fakeApi({ down: () => down, as: '502', reject: () => no });
  const adapter = createHermes({ url: 'http://hermes.test', key: 'k', fetchImpl: api.fetchImpl, log, outageGraceMs: 0, ...FAST });
  const tasks = createTaskService({ db, adapter, log, pollMs: 5 });
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Review me', brief: 'b', start: false });
  await until(() => !db.prepare("SELECT session_pending FROM tasks WHERE ref = 'SC-1'").get().session_pending, 4000);
  // Waiting past its give-up date: a review is due.
  db.prepare("UPDATE tasks SET status = 'waiting', waiting_on = 'Acme', check_at = ?, give_up_at = ? WHERE ref = 'SC-1'").run(Date.now() - 120_000, Date.now() - 60_000);
  down = true;
  assert.equal(await tasks.review('SC-1'), 'busy');
  assert.deepEqual(errors.map((m) => m.split(' for ')[0]), ['Hermes unreachable']);
  down = false;
  no = { status: 400, body: { error: 'bad request' } };
  assert.equal(await tasks.review('SC-1'), 'busy');
  assert.match(errors[1], /^review SC-1: .* -> 400/);
});

test("a background review refused in an outage's first minute waits for the outage's own entry; a start that keeps failing alone is reported", { timeout: 8000 }, async (t) => {
  const errors = [];
  const log = { log() {}, error: (m) => errors.push(m) };
  const db = openDb(':memory:');
  importSeed(db, seed);
  let down = false;
  let no = null;
  const api = fakeApi({ down: () => down, as: '502', reject: () => no });
  const adapter = createHermes({ url: 'http://hermes.test', key: 'k', fetchImpl: api.fetchImpl, log, outageGraceMs: 60_000, ...FAST });
  const tasks = createTaskService({ db, adapter, log, pollMs: 5 });
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Review me', brief: 'b', start: false });
  await until(() => !db.prepare("SELECT session_pending FROM tasks WHERE ref = 'SC-1'").get().session_pending, 4000);
  // Waiting past its give-up date: a review is due.
  db.prepare("UPDATE tasks SET status = 'waiting', waiting_on = 'Acme', check_at = ?, give_up_at = ? WHERE ref = 'SC-1'").run(Date.now() - 120_000, Date.now() - 60_000);
  // 14 Dec 2026: refused 28 s into an outage that got its own entry at 64 s.
  down = true;
  assert.equal(await tasks.review('SC-1'), 'busy');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(await tasks.review('SC-1'), 'busy', 'the same outage, asked again');
  assert.deepEqual(errors, []);
  // Everything else answers (the outage is over, never reported) and the start is refused again.
  adapter.outage.up();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(await tasks.review('SC-1'), 'busy');
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^review SC-1: .* -> 502/);
});
