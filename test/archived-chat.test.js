import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask, openDb, importSeed } from '../src/db.js';
import { createHermes } from '../src/agents/hermes/client.js';
import { createTaskService } from '../src/tasks.js';
import { quiet, seed, until, settling } from './helpers.js';

// A finished task's chat can be archived out of the agent's history (Hermes deletes the session and
// keeps its id retired). Reopening the task then made Hermes refuse the run with 409 not_found and
// the task went to Needs you with "could not start on your message". The task must carry on in a
// fresh chat instead, with the agent told to read the task record first.

const FAST = { retryBaseMs: 5, busyMaxMs: 20, busyTickMs: 5 };
const RETIRED = { error: { message: 'not_found', type: 'invalid_request_error', param: null, code: 'not_found' } };

// Hermes' HTTP API, with the ids in `retired` refused as Hermes refuses a deleted session's id.
function fakeApi(retired) {
  const runs = [];
  const made = [];
  const json = (status, body) => new Response(JSON.stringify(body), { status });
  const fetchImpl = async (url, opts = {}) => {
    const p = new URL(url).pathname;
    const method = opts.method || 'GET';
    const body = opts.body ? JSON.parse(opts.body) : {};
    if (p === '/v1/runs' && method === 'POST') {
      if (retired.has(body.session_id)) return json(409, RETIRED);
      runs.push(body);
      return json(200, { run_id: `run_${runs.length}` });
    }
    if (p === '/api/sessions' && method === 'POST') {
      if (retired.has(body.id)) return json(409, RETIRED);
      made.push(body.id);
      return json(200, { session: { id: body.id } });
    }
    if (p.startsWith('/v1/runs/') && p.endsWith('/events')) return new Response('', { status: 200 });
    if (p.startsWith('/v1/runs/')) return json(200, { status: 'completed', output: 'ok' });
    return json(200, {});
  };
  return { fetchImpl, runs, made };
}

test('a run on a retired session id is the adapter\'s "gone" error', async () => {
  const api = fakeApi(new Set(['old']));
  const adapter = createHermes({ url: 'http://hermes.test', key: 'k', fetchImpl: api.fetchImpl, log: quiet, ...FAST });
  await assert.rejects(adapter.startRun({ input: 'x', sessionId: 'old', priority: 'owner' }), (e) => e.gone === true && e.status === 409);
});

test("the owner's message on a task whose chat was archived starts in a fresh chat that reads the task first", { timeout: 5000 }, async (t) => {
  const db = openDb(':memory:');
  importSeed(db, seed);
  const retired = new Set();
  const api = fakeApi(retired);
  const adapter = createHermes({ url: 'http://hermes.test', key: 'k', fetchImpl: api.fetchImpl, log: quiet, ...FAST });
  const errors = [];
  const tasks = createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: { log() {}, error: (m) => errors.push(m) }, pollMs: 10, quickMs: 50 });
  settling(tasks);
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', tags: ['Content'], title: 'T', brief: 'b' });
  await until(() => api.runs.length === 1);
  const first = getTask(db, 'SC-1').session_id;
  assert.equal(api.runs[0].session_id, first);
  retired.add(first); // archived and deleted out of the agent's history

  await tasks.message('SC-1', 'One more thing on this');
  await until(() => api.runs.length === 2);
  const fresh = getTask(db, 'SC-1').session_id;
  assert.notEqual(fresh, first);
  assert.match(fresh, /^ttu-task-/);
  assert.ok(api.made.includes(fresh), 'the fresh chat is made under the new id');
  assert.equal(api.runs[1].session_id, fresh);
  assert.match(api.runs[1].instructions, /earlier chat is no longer in your history/);
  assert.match(api.runs[1].input, /One more thing on this/);
  assert.notEqual(getTask(db, 'SC-1').status, 'needs_you');
  assert.deepEqual(errors.filter((m) => /could not start/i.test(m)), []);

  // Later turns stay in the fresh chat, without the note.
  await tasks.message('SC-1', 'And thanks');
  await until(() => api.runs.length === 3);
  assert.equal(api.runs[2].session_id, fresh);
  assert.doesNotMatch(api.runs[2].instructions, /earlier chat is no longer/);
});
