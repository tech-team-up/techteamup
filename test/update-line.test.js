import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, importSeed } from '../src/db.js';
import { createHermes } from '../src/agents/hermes/client.js';
import { createTaskService } from '../src/tasks.js';
import { createApp } from '../src/server.js';
import { quiet, seed, until } from './helpers.js';

const LINE = 'TechTeamUp is updating. This starts by itself in about a minute.';

// Hermes' HTTP API, refusing connections while `s.down`.
function api(s) {
  let n = 0;
  const json = (status, body) => new Response(JSON.stringify(body), { status });
  return async (url, opts = {}) => {
    const p = new URL(url).pathname;
    if (s.down) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' } });
    if (p === '/v1/runs' && opts.method === 'POST' && s.full) return json(429, { error: 'full' });
    if (p === '/v1/runs' && opts.method === 'POST') return json(200, { run_id: `run_${++n}` });
    if (p === '/api/sessions' && opts.method === 'POST') return json(200, { session: { id: `api_${++n}` } });
    if (p.endsWith('/events')) return new Response('', { status: 200 });
    if (p.startsWith('/v1/runs/')) return json(200, { status: 'completed', output: 'ok' });
    return json(200, {});
  };
}

async function serve(t, { db, tasks, adapter }) {
  const app = createApp({ db, tasks, adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const l = app.listen(0, '127.0.0.1', () => r(l));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

function rig(t) {
  const s = { down: false, updating: false };
  const db = openDb(':memory:');
  importSeed(db, seed);
  const adapter = createHermes({ url: 'http://hermes.test', key: 'k', fetchImpl: api(s), log: quiet, retryBaseMs: 5, busyMaxMs: 20, busyTickMs: 5 });
  const tasks = createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10, quickMs: 50, updating: () => s.updating });
  t.after(() => tasks.stop());
  return { s, db, tasks, adapter, idOf: (ref) => db.prepare('SELECT id FROM tasks WHERE ref = ?').pluck().get(ref) };
}

test('a message sent while the agent is away for an update says so on the task, and stops saying it once it starts', { timeout: 10000 }, async (t) => {
  const { s, db, tasks, adapter, idOf } = rig(t);
  const { ref } = await tasks.create({ brand: 'SC', title: 'T', brief: 'b', start: false });
  const id = idOf(ref);
  await until(() => !db.prepare('SELECT session_pending FROM tasks WHERE id = ?').pluck().get(id));
  const base = await serve(t, { db, tasks, adapter });
  const page = async () => (await fetch(`${base}/t/${ref}`)).text();
  s.down = true;
  s.updating = true;
  await tasks.message(ref, 'Can you check over this?');
  await until(() => tasks.currentStep(id) === LINE);
  const shown = await page();
  assert.match(shown, new RegExp(`<p class="warn calm" data-part="err" data-retry>${LINE}</p>`), 'in place of the steps, and not drawn as a fault');
  assert.doesNotMatch(shown, /is restarting/);
  assert.equal((await (await fetch(`${base}/t/${ref}/partial`)).json()).calm, true);
  s.down = false;
  await until(() => db.prepare('SELECT COUNT(*) FROM queued').pluck().get() === 0, 4000);
  await until(() => tasks.updateLine(id) === null);
  assert.ok(!(await page()).includes(LINE));
});

test('a new task whose conversation cannot be made yet says it too', { timeout: 10000 }, async (t) => {
  const { s, tasks, idOf } = rig(t);
  s.down = true;
  s.updating = true;
  const { ref } = await tasks.create({ brand: 'SC', title: 'T', brief: 'b' });
  await until(() => tasks.currentStep(idOf(ref)) === LINE);
  s.down = false;
  await until(() => tasks.updateLine(idOf(ref)) === null, 6000);
});

test('no update going on, or the agent reachable during one: nothing about updating', { timeout: 10000 }, async (t) => {
  const { s, tasks, idOf } = rig(t);
  s.updating = true;
  const a = await tasks.create({ brand: 'SC', title: 'A', brief: 'b' });
  await new Promise((r) => setTimeout(r, 60));
  assert.notEqual(tasks.currentStep(idOf(a.ref)), LINE);
  s.updating = false;
  s.down = true;
  const b = await tasks.create({ brand: 'SC', title: 'B', brief: 'b' });
  await new Promise((r) => setTimeout(r, 60));
  assert.notEqual(tasks.currentStep(idOf(b.ref)), LINE);
});

test('an agent that is only full during an update is not said to be away', { timeout: 10000 }, async (t) => {
  const { s, tasks, idOf, db } = rig(t);
  const { ref } = await tasks.create({ brand: 'SC', title: 'T', brief: 'b', start: false });
  await until(() => !db.prepare('SELECT session_pending FROM tasks WHERE ref = ?').pluck().get(ref));
  s.updating = true;
  s.full = true;
  const { queued } = await tasks.message(ref, 'Go on');
  assert.equal(queued, true);
  assert.equal(tasks.updateLine(idOf(ref)), null);
  s.full = false;
  await until(() => db.prepare('SELECT COUNT(*) FROM queued').pluck().get() === 0, 4000);
});
