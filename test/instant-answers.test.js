import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask } from '../src/db.js';
import { createApp } from '../src/server.js';
import { createAuth, setOwner } from '../src/auth.js';
import { cleanRequest, createUrgent, doingFor, CANT } from '../src/urgent.js';
import { runInstructions } from '../src/tasks.js';
import { quiet, setup, tick, until } from './helpers.js';

// When the owner answers, things happen within seconds: the answer reaches a turn that is
// still going, an armed action is told what to do the moment they tap, and they see what happens now.

// A task with its first run going, and a Hermes that takes Send now (steer).
async function going() {
  const s = setup();
  s.adapter.steers = [];
  s.adapter.steerRun = async (runId, text) => {
    s.adapter.steers.push({ runId, text });
    return { accepted: true };
  };
  s.adapter.recentMessages = async () => [];
  await s.tasks.create({ brand: 'SC', project: 'Content', title: 'Ring the owner for the call test', brief: 'start' });
  assert.equal(s.adapter.runs.length, 1);
  return s;
}

test('an answer to a Needs you card reaches the turn that asked at once, not after it ends', async (t) => {
  const s = await going();
  t.after(() => s.tasks.stop());
  s.tasks.update('SC-1', { status: 'needs_you', needs: 'OK to ring you now?', options: ['Ring me', 'Not now'] });
  const r = await s.tasks.message('SC-1', 'Ring me');
  assert.equal(r.steered, true);
  assert.equal(s.adapter.steers.length, 1);
  assert.equal(s.adapter.steers[0].runId, 'run_1');
  assert.match(s.adapter.steers[0].text, /Ring me/);
  assert.equal(s.adapter.runs.length, 1, 'no second run: it went into the going one');
  assert.equal(getTask(s.db, 'SC-1').status, 'working');
});

test('a message while the assistant is simply working still waits its turn (Send now stays the owner\'s choice)', async (t) => {
  const s = await going();
  t.after(() => s.tasks.stop());
  const r = await s.tasks.message('SC-1', 'also check the footer');
  assert.equal(r.queued, true);
  assert.notEqual(r.steered, true);
  assert.equal(s.adapter.steers.length, 0);
});

test('an urgent answer handed to the task goes into the going turn (now)', async (t) => {
  const s = await going();
  t.after(() => s.tasks.stop());
  const r = await s.tasks.message('SC-1', 'Answer to your urgent request "OK to ring you?": Ring me', { via: 'Urgent request', now: true });
  assert.equal(r.steered, true);
  assert.match(s.adapter.steers[0].text, /Relayed from Urgent request[\s\S]*Ring me/);
});

test('with nothing running, an answer starts a run straight away as before', async (t) => {
  const s = await going();
  t.after(() => s.tasks.stop());
  s.tasks.update('SC-1', { status: 'needs_you', needs: 'OK to ring you now?', options: ['Ring me', 'Not now'] });
  s.adapter.status.run_1 = { status: 'completed' };
  await until(() => s.db.prepare("SELECT status FROM task_runs WHERE run_id = 'run_1'").get()?.status !== 'running');
  await tick(60);
  await s.tasks.message('SC-1', 'Ring me');
  await until(() => s.adapter.runs.length === 2);
  assert.match(s.adapter.runs[1].input, /Ring me/);
  assert.equal(s.adapter.steers.length, 0);
});

test('armed request: what happens per answer is checked, kept and told to the owner with the answer', async () => {
  assert.throws(() => cleanRequest({ kind: 'confirm', question: 'q', options: ['Ring me', 'Not now'], doing: { Maybe: 'x' } }), /not one of the options/);
  assert.throws(() => cleanRequest({ kind: 'confirm', question: 'q', options: ['A', 'B'], doing: 'Ringing' }), /doing is/);
  assert.throws(() => cleanRequest({ kind: 'confirm', question: 'q', options: ['A', 'B'], doing: { A: 'x'.repeat(61) } }), /one short line/);
  const c = cleanRequest({ kind: 'confirm', question: 'q', options: ['Ring me', 'Not now'], doing: { 'Ring me': '  Ringing  you now ' } });
  assert.deepEqual(c.doing, { 'Ring me': 'Ringing you now' });
  assert.equal(doingFor({ doing: JSON.stringify(c.doing) }, 'Ring me'), 'Ringing you now');
  assert.equal(doingFor({ doing: JSON.stringify(c.doing) }, 'Not now'), null);
  const k = { doing: JSON.stringify(cleanRequest({ kind: 'code', question: 'q', doing: { '*': 'Signing in now' } }).doing) };
  assert.equal(doingFor(k, '123456'), 'Signing in now');
  assert.equal(doingFor(k, CANT), null, "Can't now never says the action is happening");

  const ctx = setup();
  const t1 = await ctx.tasks.create({ brand: 'SC', title: 'Call test', brief: 'b', start: false });
  const notes = [];
  const u = createUrgent({ db: ctx.db, log: quiet, handoverMs: 30, deliver: async () => {}, report: async (task, text) => notes.push({ ref: task.ref, text }) });
  const r = u.raise({ ref: t1.ref, kind: 'confirm', question: 'OK to ring you?', options: ['Ring me', 'Not now'], doing: { 'Ring me': 'Ringing you now' } });
  const w = u.wait(r.id, 30);
  await tick(10);
  const a = u.answer(r.id, 'Ring me');
  assert.equal(a.doing, 'Ringing you now');
  assert.equal((await w).doing, 'Ringing you now');
  assert.deepEqual(await u.report(r.id, 'Call placed (CA123), answered after 7 s'), { id: r.id, reported: true });
  assert.equal(notes.length, 1);
  assert.match(notes[0].text, /"OK to ring you\?" \(answered: Ring me\): Call placed \(CA123\)/);
  await assert.rejects(u.report(r.id, '  '), /text is required/);
  ctx.tasks.stop();
  u.stop();
});

test('the hand-over to the task tells the assistant the owner is waiting on it', async () => {
  const ctx = setup();
  const t1 = await ctx.tasks.create({ brand: 'SC', title: 'Call test', brief: 'b', start: false });
  const got = [];
  const u = createUrgent({ db: ctx.db, log: quiet, handoverMs: 20, deliver: async (task, text) => got.push(text) });
  const r = u.raise({ ref: t1.ref, kind: 'confirm', question: 'OK to ring you?', options: ['Ring me', 'Not now'] });
  u.answer(r.id, 'Ring me');
  await until(() => got.length === 1, 1000);
  assert.match(got[0], /Ring me\. They are waiting on what happens next: act on it now\./);
  ctx.tasks.stop();
  u.stop();
});

test('over HTTP: an armed request answered from the page returns what happens now, and the runner reports back to the task', async (t) => {
  const ctx = setup();
  const t1 = await ctx.tasks.create({ brand: 'SC', title: 'Call test', brief: 'b', start: false });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', urgentToken: 'only-urgent', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, token) => fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  const r = await (await post('/api/urgent', { ref: t1.ref, kind: 'confirm', question: 'OK to ring you?', options: ['Ring me', 'Not now'], doing: { 'Ring me': 'Ringing you now' }, from: 'Max', wait_s: 0 }, 'only-urgent')).json();
  const waiting = fetch(`${base}/api/urgent/${r.id}?wait_s=20`, { headers: { Authorization: 'Bearer only-urgent' } }).then((x) => x.json());
  await tick(50);
  const a = await (await post(`/u/${r.id}/answer`, { answer: 'Ring me' })).json();
  assert.equal(a.doing, 'Ringing you now');
  assert.equal(a.from, 'Max');
  assert.equal((await waiting).answer, 'Ring me');
  assert.equal((await post(`/api/urgent/${r.id}/report`, { text: 'Call placed' })).status, 401);
  const rep = await post(`/api/urgent/${r.id}/report`, { text: 'Call placed (CA1), you answered after 7 s' }, 'only-urgent');
  assert.equal(rep.status, 200);
  const note = ctx.db.prepare('SELECT * FROM notes WHERE task_id = ?').get(getTask(ctx.db, t1.ref).id);
  assert.equal(note.source, 'Urgent action');
  assert.match(note.text, /Call placed \(CA1\)/);
});

test('the run prompt says never to hold a tool call open waiting on the owner, and carries the install\'s own rules for its agent', () => {
  const text = runInstructions({ ref: 'SC-9', title: 'x', brand: 'SC', tags: [] }, 'https://app.test');
  assert.match(text, /Never hold a tool call open waiting on them \(no sleep or poll loops, no long foreground waits on urgent requests or replies\): end your turn\./);
  assert.match(text, /into your turn if one is still going/);
  assert.doesNotMatch(text, /Rules from this install|your name is/);
  const rules = 'Arm instant actions with our runner: urgent-runner --on "Ring me=<command>".';
  const own = runInstructions({ ref: 'SC-9', title: 'x', brand: 'SC', tags: [], people: { worker: { agent: { name: 'Max', rules } } } }, 'https://app.test');
  assert.ok(own.includes(`Rules from this install for Max:\n${rules}`));
  assert.match(own, /^In TechTeamUp your name is Max\./m);
  const chat = runInstructions({ ref: 'CHAT-0', title: 'Group chat', status: 'chat', brand: 'SYS', tags: [], people: { worker: { agent: { name: 'Max', rules } } } }, 'https://app.test');
  assert.ok(chat.endsWith(`Rules from this install for Max:\n${rules}`));
});

test('behind the sign-in gate, a runner with only its token can raise, wait, report and cancel (live has the gate on)', async (t) => {
  const ctx = setup();
  await setOwner(ctx.db, 'owner@example.com', 'a-long-test-password');
  const t1 = await ctx.tasks.create({ brand: 'SC', title: 'Call test', brief: 'b', start: false });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth: createAuth({ db: ctx.db, log: quiet, bearer: 'secret' }), mcpToken: 'secret', urgentToken: 'only-urgent', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const h = { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Bearer only-urgent' };
  const r = await (await fetch(`${base}/api/urgent`, { method: 'POST', headers: h, body: JSON.stringify({ ref: t1.ref, kind: 'confirm', question: 'OK to ring you?', options: ['Ring me', 'Not now'], wait_s: 0 }) })).json();
  assert.equal(r.status, 'open');
  assert.equal((await fetch(`${base}/api/urgent/${r.id}?wait_s=0`, { headers: h })).status, 200);
  const rep = await fetch(`${base}/api/urgent/${r.id}/report`, { method: 'POST', headers: h, body: JSON.stringify({ text: 'nothing armed fired yet' }) });
  assert.equal(rep.status, 200, 'the report path is let through to its own token check');
  assert.equal((await fetch(`${base}/api/urgent/${r.id}/cancel`, { method: 'POST', headers: h, body: '{}' })).status, 200);
  // Without the token, still refused.
  assert.equal((await fetch(`${base}/api/urgent/${r.id}/report`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: '{"text":"x"}' })).status, 401);
});
