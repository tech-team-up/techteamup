import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUSY_RETRIES, createAsk } from '../src/ask.js';
import { createHermes } from '../src/agents/hermes/client.js';
import { setup, quiet, until, tick } from './helpers.js';
import { getTask, tagSet } from '../src/db.js';

const down = () => Object.assign(new Error('Hermes POST /api/sessions -> 502: '), { status: 502, unreachable: true });
const row = (db, id) => db.prepare('SELECT * FROM asks WHERE id = ?').get(id);
function fixture(t, extra = {}) {
  const c = setup();
  t.after(() => c.tasks.stop());
  const make = () => {
    const a = createAsk({ ...c, baseUrl: 'https://app.test', log: quiet, pollMs: 5, retryMs: 5, ...extra });
    t.after(() => a.stop());
    return a;
  };
  return { ...c, make };
}

test('ask session-create 502 stays pending and automatically recovers without losing owner text', async (t) => {
  const c = fixture(t); const { adapter, db } = c;
  const create = adapter.createSession; let unavailable = true; let attempts = 0;
  adapter.createSession = async (...a) => { attempts++; if (unavailable) throw down(); return create(...a); };
  const ask = c.make(); const text = 'Owner words\nExact second line'; const id = ask.start(text);
  await tick(40);
  assert.equal(ask.get(id).status, 'running');
  assert.equal(row(db, id).ended_at, null);
  assert.ok(attempts > 1);
  unavailable = false;
  await until(() => adapter.runs.length === 1);
  assert.equal(adapter.runs[0].input, text);
  adapter.status[adapter.runs[0].id] = { status: 'completed', output: (await c.tasks.create({ brand: 'SC', title: 'Filed', brief: 'b', start: false, ask: id })).ref };
  await until(() => ask.get(id).status === 'done');
  assert.equal(adapter.sessions.filter((s) => /^ttu-ask-/.test(s.id ?? s)).length, 1);
  assert.equal(getTask(db, ask.get(id).ref).request, text);
});

test('ask run-start outage retries same key and session; a permanent refusal still keeps the words as a task', async (t) => {
  const c = fixture(t); const { adapter } = c;
  let unavailable = true; const seen = []; const start = adapter.startRun;
  adapter.startRun = async (a) => { seen.push(a); if (unavailable) throw down(); return start(a); };
  const ask = c.make(); const id = ask.start('keep me');
  await tick(35); assert.equal(ask.get(id).status, 'running');
  unavailable = false; await until(() => adapter.runs.length === 1);
  assert.equal(new Set(seen.map((a) => a.idempotencyKey)).size, 1);
  assert.equal(adapter.sessions.length, 1);
  adapter.status[adapter.runs[0].id] = { status: 'completed', output: 'ok' };
  await until(() => ask.get(id).status === 'done');
  adapter.createSession = async () => { throw Object.assign(new Error('invalid request'), { status: 400 }); };
  // Tasks only: the intake refused for good, so the app files the words itself (nothing typed is lost).
  const bad = ask.start('bad'); await until(() => ask.get(bad).status === 'done');
  assert.equal(getTask(c.db, ask.get(bad).ref).request, 'bad');
});

test('pending asks survive restart and age; retention never deletes pending owner work', async (t) => {
  const c = fixture(t, { keepMs: 100, resumeMs: 10 });
  const create = c.adapter.createSession;
  c.adapter.createSession = async () => { throw down(); };
  const first = c.make(); const id = first.start('old but pending');
  await tick(20); first.stop(); await tick(10);
  c.db.prepare('UPDATE asks SET started = ? WHERE id = ?').run(Date.now() - 10 * 86400000, id);
  const second = c.make(); second.resume(); second.resume();
  second.start('other');
  assert.ok(row(c.db, id));
  assert.equal(second.get(id).status, 'running');
  c.adapter.createSession = create;
  await until(() => c.adapter.runs.length === 2);
  await tick(40); assert.equal(c.adapter.runs.length, 2);
  for (const r of c.adapter.runs) c.adapter.status[r.id] = { status: 'completed', output: 'ok' };
});

test('cancel during session-create outage never starts after recovery or restart', async (t) => {
  const c = fixture(t); const create = c.adapter.createSession;
  c.adapter.createSession = async () => { throw down(); };
  const ask = c.make(); const id = ask.start('cancel me'); await tick(20);
  assert.equal((await ask.cancel(id)).status, 'cancelled');
  c.adapter.createSession = create; c.make().resume(); await tick(40);
  assert.equal(c.adapter.runs.length, 0);
});

test('cancellation while session-create is in flight cannot start a run afterwards', async (t) => {
  const c = fixture(t); const create = c.adapter.createSession;
  let release; c.adapter.createSession = async (...a) => { await new Promise((r) => { release = r; }); return create(...a); };
  const ask = c.make(); const id = ask.start('cancel in flight');
  await until(() => release);
  const cancelling = ask.cancel(id); release(); await cancelling;
  assert.equal(c.adapter.runs.length, 0);
  assert.equal(ask.get(id).status, 'cancelled');
});

test('ambiguous session-create timeout across restart reuses the caller-chosen session ID', async (t) => {
  const c = fixture(t); const sessions = new Map(); const attempts = []; let outage = true;
  const h = createHermes({ url: 'http://stub.test', key: 'test', log: quiet, retryBaseMs: 1, fetchImpl: async (url, opts) => {
    const p = new URL(url).pathname;
    if (p === '/api/sessions' && opts.method === 'POST') {
      const body = JSON.parse(opts.body); attempts.push(body);
      if (!sessions.has(body.id)) {
        sessions.set(body.id, { id: body.id, title: body.title });
        throw Object.assign(new Error('accepted but response lost'), { name: 'TimeoutError' });
      }
      if (outage) return new Response('', { status: 502 });
      return Response.json({ error: 'session already exists' }, { status: 409 });
    }
    if (p.startsWith('/api/sessions/')) {
      if (outage) return new Response('', { status: 502 });
      const s = sessions.get(decodeURIComponent(p.split('/').at(-1)));
      return Response.json(s ? { session: s } : {}, { status: s ? 200 : 404 });
    }
    throw new Error('Unexpected ' + p);
  } });
  c.adapter.createSession = h.createSession;
  const first = c.make(); const id = first.start('ambiguous'); await tick(25);
  first.stop(); await tick(15);
  outage = false;
  const second = c.make(); second.resume();
  await until(() => c.adapter.runs.length === 1);
  assert.equal(sessions.size, 1);
  assert.ok(attempts[0].id, 'session identity sent before any ambiguous write');
  assert.equal(new Set(attempts.map((a) => a.id)).size, 1);
  assert.equal(row(c.db, id).session_id, attempts[0].id);
  c.adapter.status[c.adapter.runs[0].id] = { status: 'completed', output: 'ok' };
});

test('run accepted but response lost resumes once after restart with the same key', async (t) => {
  const c = fixture(t); const accepted = new Map(); const start = c.adapter.startRun;
  let outage = true;
  c.adapter.startRun = async (args) => {
    if (!accepted.has(args.idempotencyKey)) accepted.set(args.idempotencyKey, await start(args));
    if (outage) throw Object.assign(new Error('response lost'), { name: 'TimeoutError' });
    return accepted.get(args.idempotencyKey);
  };
  const first = c.make(); const id = first.start('exact run input');
  await until(() => accepted.size === 1); first.stop(); await tick(20);
  outage = false; const second = c.make(); second.resume();
  await until(() => row(c.db, id).run_id);
  assert.equal(c.adapter.runs.length, 1);
  assert.equal(c.adapter.runs[0].input, 'exact run input');
  c.adapter.status[c.adapter.runs[0].id] = { status: 'completed', output: 'ok' };
  await until(() => second.get(id).status === 'done');
});

// Hermes fingerprints the whole start under its key and refuses a changed one (409). The intake's
// rules carry the live catalogue (tags, projects) and strategies, so a start resumed after a restart
// must send the rules it sent first, or Hermes refuses it while it runs the first one unseen.
test('run accepted but response lost resumes after restart with the same rules, even when the catalogue changed', async (t) => {
  const c = fixture(t); const accepted = new Map(); const start = c.adapter.startRun;
  let outage = true;
  c.adapter.startRun = async (args) => {
    const was = accepted.get(args.idempotencyKey);
    if (was && was.instructions !== args.instructions) throw Object.assign(new Error('Hermes POST /v1/runs -> 409: idempotency_key_conflict'), { status: 409, taken: true });
    if (!was) accepted.set(args.idempotencyKey, { instructions: args.instructions, id: await start(args) });
    if (outage) throw Object.assign(new Error('response lost'), { name: 'TimeoutError' });
    return accepted.get(args.idempotencyKey).id;
  };
  const first = c.make(); const id = first.start('exact run input');
  await until(() => accepted.size === 1); first.stop(); await tick(20);
  tagSet(c.db, { name: 'Brand new work type', kind: 'work' }); // the catalogue moves on meanwhile
  outage = false; const second = c.make(); second.resume();
  await until(() => row(c.db, id).run_id || row(c.db, id).status === 'failed');
  assert.equal(row(c.db, id).error, null);
  assert.equal(c.adapter.runs.length, 1, 'one intake run');
  c.adapter.status[c.adapter.runs[0].id] = { status: 'completed', output: 'ok' };
  await until(() => second.get(id).status === 'done');
});

test('cancel while run start is unavailable does not retry after recovery', async (t) => {
  const c = fixture(t); const start = c.adapter.startRun; let calls = 0;
  c.adapter.startRun = async () => { calls++; throw down(); };
  const ask = c.make(); const id = ask.start('cancel waiting start');
  await until(() => calls > 0); await ask.cancel(id);
  c.adapter.startRun = start; c.make().resume(); await tick(30);
  assert.equal(c.adapter.runs.length, 0); assert.equal(ask.get(id).status, 'cancelled');
});

test('session conflict on a deleted identity is not accepted as a successful create', async () => {
  const adapter = createHermes({ url: 'http://stub.test', key: 'test', log: quiet, fetchImpl: async (url, opts) =>
    Response.json({ error: 'deleted' }, { status: opts.method === 'POST' ? 409 : 404 }) });
  await assert.rejects(adapter.createSession('gone', { id: 'gone' }), { status: 404 });
});

test('a busy Hermes refusing the session create with a 500 is tried again, not failed at once', async (t) => {
  const c = fixture(t); const { adapter } = c;
  const create = adapter.createSession; let refusals = 2; let attempts = 0;
  adapter.createSession = async (...a) => {
    attempts++;
    if (refusals-- > 0) throw Object.assign(new Error('Hermes POST /api/sessions -> 500: Server got itself in trouble'), { status: 500 });
    return create(...a);
  };
  const ask = c.make(); const id = ask.start('asked while Hermes was busy');
  await until(() => adapter.runs.length === 1);
  assert.equal(attempts, 3);
  assert.equal(adapter.runs[0].input, 'asked while Hermes was busy');
  assert.notEqual(ask.get(id).status, 'failed');
  adapter.status[adapter.runs[0].id] = { status: 'completed', output: 'ok' };
});

test('a session create that keeps answering 500 stops retrying in the end, and the words become a task', async (t) => {
  const c = fixture(t); const { adapter } = c; let attempts = 0;
  adapter.createSession = async () => { attempts++; throw Object.assign(new Error('Hermes POST /api/sessions -> 500: broken'), { status: 500 }); };
  const ask = c.make(); const id = ask.start('never works');
  await until(() => ask.get(id).status === 'done', 5000);
  // The intake's own tries, then the task's session (it fails too, so the task asks the owner).
  assert.ok(attempts >= BUSY_RETRIES + 1);
  assert.equal(getTask(c.db, ask.get(id).ref).request, 'never works');
  assert.equal(adapter.runs.length, 0);
});
