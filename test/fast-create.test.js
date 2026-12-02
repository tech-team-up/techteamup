import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAsk, intakeCatalogue, intakeInstructions } from '../src/ask.js';
import { getTask, tagList } from '../src/db.js';
import { createApp } from '../src/server.js';
import { createTaskService } from '../src/tasks.js';
import { setStrategy } from '../src/strategy.js';
import { listProjects } from '../src/projects.js';
import { quiet, setup, until } from './helpers.js';

// Filing a task waited on Hermes making its session (seconds when Hermes is busy) and on
// its first run being accepted, and the Ask box waited for the intake's closing reply on top.

const gate = () => {
  let open;
  const p = new Promise((r) => (open = r));
  return { p, open };
};

test('task_create answers as soon as the task is saved, before Hermes has made its session; the run follows', { timeout: 5000 }, async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const slow = gate();
  const made = adapter.createSession.bind(adapter);
  adapter.createSession = async (title, opts) => {
    await slow.p; // Hermes busy: its session write takes seconds
    return made(title, opts);
  };
  // the raw service: setup's create waits for the background (as most tests want); this one must not
  const svc = createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10 });
  t.after(() => svc.stop());
  const t0 = Date.now();
  const r = await svc.create({ brand: 'SC', tags: ['Content'], title: 'Reply to reviews', brief: 'do it' });
  assert.ok(Date.now() - t0 < 200, 'answered without waiting for Hermes');
  assert.equal(r.ref, 'SC-1');
  const task = getTask(db, 'SC-1');
  assert.equal(task.session_pending, 1);
  assert.equal(task.start_pending, 1);
  assert.match(task.session_id, /^ttu-task-/);
  assert.equal(adapter.runs.length, 0);

  // The task page opens while its session is still being made (nothing has happened in it yet).
  const app = createApp({ db, tasks: svc, adapter: { ...adapter, messages: async () => { throw new Error('Hermes GET /api/sessions/x/messages -> 404'); } }, mcpToken: 'secret', log: quiet });
  const server = await new Promise((res) => {
    const s = app.listen(0, '127.0.0.1', () => res(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const page = await fetch(`http://127.0.0.1:${server.address().port}/t/SC-1`);
  assert.equal(page.status, 200);
  assert.doesNotMatch(await page.text(), /Could not load/);

  slow.open();
  await until(() => adapter.runs.length === 1);
  assert.equal(adapter.runs[0].sessionId, task.session_id);
  assert.deepEqual(adapter.sessions, [{ id: task.session_id, title: 'SC-1 Reply to reviews' }]);
  const after = getTask(db, 'SC-1');
  assert.equal(after.session_pending, 0);
  assert.equal(after.start_pending, 0);
});

test('a message sent before the session exists waits for it, then goes to that session', { timeout: 5000 }, async (t) => {
  const { db, adapter } = setup();
  const slow = gate();
  const made = adapter.createSession.bind(adapter);
  let calls = 0;
  adapter.createSession = async (title, opts) => {
    calls++;
    await slow.p;
    return made(title, opts);
  };
  const svc = createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10 });
  t.after(() => svc.stop());
  await svc.create({ brand: 'SC', tags: ['Content'], title: 'Quiet one', brief: 'b', start: false });
  const sending = svc.message('SC-1', 'Please start');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(adapter.runs.length, 0);
  slow.open();
  await sending;
  await until(() => adapter.runs.length === 1);
  assert.equal(calls, 1, 'one session, however many callers waited for it');
  assert.equal(adapter.runs[0].sessionId, getTask(db, 'SC-1').session_id);
});

test('Hermes unreachable while making the session: waited out, then the task starts', { timeout: 8000 }, async (t) => {
  const { db, adapter } = setup();
  const made = adapter.createSession.bind(adapter);
  let fails = 1;
  adapter.createSession = async (title, opts) => {
    if (fails-- > 0) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    return made(title, opts);
  };
  const svc = createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10 });
  t.after(() => svc.stop());
  await svc.create({ brand: 'SC', tags: ['Content'], title: 'Outage', brief: 'b' });
  await until(() => adapter.runs.length === 1, 4000);
  assert.equal(getTask(db, 'SC-1').status, 'working');
});

test('after a restart, a task whose session was never made gets it (and one waiting to start, its run)', { timeout: 5000 }, async (t) => {
  const { db, adapter } = setup();
  const never = gate();
  adapter.createSession = async () => never.p; // the process stops before Hermes answers
  const svc = createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10 });
  await svc.create({ brand: 'SC', tags: ['Content'], title: 'Quiet', brief: 'b', start: false });
  await svc.create({ brand: 'SC', tags: ['Content'], title: 'Starting', brief: 'go' });
  svc.stop();
  const h2 = (await import('./helpers.js')).fakeAgent();
  const sessions = [];
  h2.createSession = async (title, opts) => {
    sessions.push({ title, id: opts?.id });
    return opts?.id;
  };
  const svc2 = createTaskService({ db, adapter: h2, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10 });
  t.after(() => svc2.stop());
  svc2.resume();
  await until(() => h2.runs.length === 1 && sessions.length === 2);
  assert.deepEqual(sessions.map((s) => s.title).sort(), ['SC-1 Quiet', 'SC-2 Starting']);
  assert.equal(sessions.find((s) => s.title === 'SC-1 Quiet').id, getTask(db, 'SC-1').session_id);
  assert.equal(h2.runs[0].input, 'go');
  assert.equal(getTask(db, 'SC-1').session_pending, 0);
  assert.equal(getTask(db, 'SC-2').session_pending, 0);
});

test('Ask box: the intake gets the names to file with in one call, and the ask shows the task as soon as it is filed', { timeout: 5000 }, async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const ask = createAsk({ db, adapter, baseUrl: 'https://app.test', tasks, log: quiet, pollMs: 5 });
  t.after(() => ask.stop());
  const id = ask.start('Get us listed on Trade Show Weekly');
  await until(() => adapter.runs.length === 1);
  const instr = adapter.runs[0].instructions;
  // everything task_create needs is in the instructions, with this ask's id
  assert.match(instr, new RegExp(`ask="${id}"`));
  assert.match(instr, /ONE call to the TechTeamUp task_create tool/);
  assert.match(instr, /do not need tool_describe, tags_list or projects_list/);
  for (const b of tagList(db).filter((x) => x.kind === 'brand')) assert.ok(instr.includes(b.name), b.name);
  for (const w of tagList(db).filter((x) => x.kind === 'work')) assert.ok(instr.includes(w.name), w.name);
  for (const p of listProjects(db)) assert.ok(instr.includes(p.name), p.name);
  assert.equal(ask.get(id).status, 'running');

  // The intake files the task (its closing reply has not come yet): the ask shows it at once.
  await tasks.create({ brand: 'SC', tags: ['Content'], title: 'Listing', brief: 'b', ask: id });
  assert.deepEqual(ask.get(id), { status: 'filed', ref: 'SC-1', title: 'Listing', answer: null, error: null });
  assert.equal(getTask(db, 'SC-1').request, 'Get us listed on Trade Show Weekly');

  // Its closing reply arrives without the ref: the ask still ends on the task it filed.
  adapter.status[adapter.runs[0].id] = { status: 'completed', output: 'Filed.' };
  await until(() => ask.get(id).status === 'done');
  assert.equal(ask.get(id).ref, 'SC-1');
});

test('Ask box: an intake that also records big picture strategy keeps showing its reply, not the task', { timeout: 5000 }, async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const ask = createAsk({ db, adapter, baseUrl: 'https://app.test', tasks, log: quiet, pollMs: 5 });
  t.after(() => ask.stop());
  const id = ask.start('Moving forward, Sample Co is all about trade buyers');
  await until(() => adapter.runs.length === 1);
  setStrategy(db, { brand: 'SC', text: 'Trade buyers first.', owner_words: 'Moving forward...', via: 'Ask box' });
  await tasks.create({ brand: 'SC', tags: ['Admin'], title: 'Check plans against the strategy', brief: 'b', ask: id });
  assert.equal(ask.get(id).status, 'running', 'not flown to the task');
  adapter.status[adapter.runs[0].id] = { status: 'completed', output: 'Held as Sample Co strategy; checking task SC-1.' };
  await until(() => ask.get(id).status === 'done');
  assert.match(ask.get(id).answer, /Held as Sample Co strategy/);
  assert.equal(ask.get(id).task, 'SC-1');
});

test('an ask id that is not running (or unknown) is ignored by task_create', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  db.prepare("INSERT INTO asks (id, text, files, started, status) VALUES ('old', 'x', '[]', ?, 'done')").run(Date.now());
  const r = await tasks.create({ brand: 'SC', title: 'A', brief: 'b', start: false, ask: 'old' });
  const r2 = await tasks.create({ brand: 'SC', title: 'B', brief: 'b', start: false, ask: 'nope' });
  assert.deepEqual([r.ref, r2.ref], ['SC-1', 'SC-2']);
  assert.equal(db.prepare("SELECT filed_ref FROM asks WHERE id = 'old'").get().filed_ref, null);
});

test('intake instructions: files keep start=false; the catalogue lists brands, work and projects by brand', () => {
  const { db } = setup();
  const cat = intakeCatalogue(db);
  assert.match(cat, /^Brands: /);
  assert.match(cat, /\nTypes of work: /);
  assert.match(cat, /\n- Sample Co: /);
  assert.match(intakeInstructions('https://app.test', { files: true, askId: 'a1', catalogue: cat }), /start=false, ask="a1"/);
  assert.match(intakeInstructions('https://app.test', { askId: 'a1', catalogue: cat }), /start=true, ask="a1"/);
});
