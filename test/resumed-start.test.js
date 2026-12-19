import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask, openDb, importSeed } from '../src/db.js';
import { createHermes } from '../src/agents/hermes/client.js';
import { createTaskService } from '../src/tasks.js';
import { quiet, seed, until, settling } from './helpers.js';

// A task's start that Hermes took just as the app restarted for a release (the answer never came
// back: the client went away) is started again on start-up with the same Idempotency-Key. Hermes
// fingerprints the whole request body under that key: the same body replays the run it already
// took, a different one is refused with 409 idempotency_key_conflict. The app used to rebuild the
// instructions afresh (they carry the task's current state), so the resumed start differed, Hermes
// refused it, and the owner got a "run failed" card while the first start ran unseen. A start
// resumed after a restart must send the exact request it sent first, and a conflict that still
// happens (a start written down by an older build) is Hermes already holding the start, never a
// failure for the owner.

const FAST = { retryBaseMs: 5, busyMaxMs: 20, busyTickMs: 5 };

// Hermes' /v1/runs with its idempotency: one admission per key, replayed for the same body,
// refused 409 for a different one. hang(): the answer to this admission never comes back.
function fakeHermes({ hang = () => false } = {}) {
  const admitted = new Map(); // key -> { body, runId }
  const posts = [];
  let runs = 0;
  let sessions = 0;
  const json = (status, body) => new Response(JSON.stringify(body), { status });
  const fetchImpl = async (url, opts = {}) => {
    const p = new URL(url).pathname;
    const method = opts.method || 'GET';
    if (p === '/v1/runs' && method === 'POST') {
      const key = opts.headers['Idempotency-Key'];
      const body = JSON.parse(opts.body);
      const print = JSON.stringify(body);
      posts.push({ key, body });
      const had = key && admitted.get(key);
      if (had) {
        if (had.print !== print) return json(409, { error: { message: 'Idempotency-Key was already used with a different request payload', code: 'idempotency_key_conflict' } });
        return json(202, { run_id: had.runId, status: 'running', replayed: true });
      }
      const runId = `run_${++runs}`;
      if (key) admitted.set(key, { print, runId });
      if (hang(body)) return new Promise(() => {}); // taken, but the app restarts before the answer
      return json(202, { run_id: runId, status: 'running' });
    }
    if (p === '/api/sessions' && method === 'POST') return json(200, { session: { id: `api_${++sessions}` } });
    if (p.startsWith('/v1/runs/') && p.endsWith('/events')) return new Response('', { status: 200 });
    if (p.startsWith('/v1/runs/')) return json(200, { status: 'running' });
    return json(200, {});
  };
  return { fetchImpl, posts, admitted, runCount: () => runs };
}

function service(api, { db = openDb(':memory:'), errors = [], fresh = true } = {}) {
  if (fresh) importSeed(db, seed);
  const adapter = createHermes({ url: 'http://hermes.test', key: 'k', fetchImpl: api.fetchImpl, log: quiet, ...FAST });
  const tasks = createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: { log() {}, error: (m) => errors.push(m) }, pollMs: 10, quickMs: 50 });
  settling(tasks);
  return { db, tasks, adapter };
}

// The task's state moves on between the first try and the restart (its title here; in the
// incident the instructions' live state), so instructions rebuilt on start-up would differ.
const moveOn = (db, ref) => db.prepare('UPDATE tasks SET title = ? WHERE ref = ?').run('Renamed while the app restarted', ref);

test('a start with files, cut by an app restart after Hermes took it, resumes as the same run: no 409, no failure card', { timeout: 10000 }, async (t) => {
  let cut = true;
  const api = fakeHermes({ hang: () => cut });
  const db = openDb(':memory:');
  const errors = [];
  const first = service(api, { db, errors });
  const task = await first.tasks.create({ brand: 'SC', tags: ['Content'], title: 'T', brief: 'b', start: false });
  void first.tasks.startAttached(task.ref, { text: 'see the picture', images: [] });
  await until(() => api.posts.length === 1, 4000);
  first.tasks.stop(); // the release restart, before Hermes' answer came back
  cut = false;
  moveOn(db, task.ref);
  const second = service(api, { db, errors, fresh: false });
  t.after(() => second.tasks.stop());
  second.tasks.resume();
  await until(() => api.posts.length === 2, 4000);
  await until(() => db.prepare("SELECT run_id FROM task_runs WHERE run_id = 'run_1'").get(), 4000);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(api.posts[1].key, api.posts[0].key, 'the resumed start reuses its key');
  assert.deepEqual(api.posts[1].body, api.posts[0].body, 'and sends the exact request it sent first');
  assert.equal(api.runCount(), 1, 'Hermes holds one run for it');
  assert.equal(getTask(db, task.ref).status, 'working');
  assert.equal(getTask(db, task.ref).needs, '');
  assert.equal(getTask(db, task.ref).turn_pending, null);
  assert.ok(!errors.some((e) => /start failed/.test(e)), errors.join('\n'));
});

test('a plain first start cut by an app restart after Hermes took it is not started twice', { timeout: 10000 }, async (t) => {
  let cut = true;
  const api = fakeHermes({ hang: () => cut });
  const db = openDb(':memory:');
  const first = service(api, { db });
  void first.tasks.create({ brand: 'SC', tags: ['Content'], title: 'T', brief: 'b' }).catch(() => {});
  await until(() => api.posts.length === 1, 4000);
  first.tasks.stop();
  cut = false;
  moveOn(db, 'SC-1');
  const second = service(api, { db, fresh: false });
  t.after(() => second.tasks.stop());
  second.tasks.resume();
  await until(() => api.posts.length === 2, 4000);
  await until(() => db.prepare("SELECT run_id FROM task_runs WHERE run_id = 'run_1'").get(), 4000);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(api.posts[1].key, api.posts[0].key, 'the first start has a key kept across the restart');
  assert.deepEqual(api.posts[1].body, api.posts[0].body);
  assert.equal(api.runCount(), 1, 'one run, not a second start of the same brief');
  assert.equal(getTask(db, 'SC-1').start_pending, 0);
  assert.equal(getTask(db, 'SC-1').needs, '');
});

test('a start written down without its request (older build) that Hermes refuses 409 conflict is picked up, never a failure card', { timeout: 10000 }, async (t) => {
  const api = fakeHermes();
  const db = openDb(':memory:');
  importSeed(db, seed);
  // What the older build left: Hermes took this key with a request we no longer have.
  const boot = service(api, { db, fresh: false });
  const task = await boot.tasks.create({ brand: 'SC', tags: ['Content'], title: 'T', brief: 'b', start: false });
  boot.tasks.stop();
  const session = getTask(db, task.ref).session_id;
  api.admitted.set('old-key', { print: JSON.stringify({ input: 'b', session_id: session, instructions: 'what the old build sent' }), runId: 'run_taken' });
  db.prepare('UPDATE tasks SET turn_pending = ? WHERE ref = ?').run(JSON.stringify({ kind: 'start', input: 'b', key: 'old-key' }), task.ref);
  const errors = [];
  const second = service(api, { db, errors, fresh: false });
  t.after(() => second.tasks.stop());
  second.tasks.resume();
  await until(() => db.prepare('SELECT 1 FROM task_runs t JOIN tasks k ON k.id = t.task_id WHERE k.ref = ?').get(task.ref), 4000);
  await new Promise((r) => setTimeout(r, 150));
  const fresh = getTask(db, task.ref);
  assert.equal(fresh.status, 'working', fresh.needs);
  assert.equal(fresh.needs, '');
  assert.equal(fresh.turn_pending, null);
  const follow = api.posts.at(-1);
  assert.notEqual(follow.key, 'old-key', 'the follow-on turn has a key of its own');
  assert.match(String(follow.body.input), /restart/i, 'it tells the agent its start already went in');
  assert.ok(!errors.some((e) => /start failed/.test(e)), errors.join('\n'));
});
