import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask, importSeed, listTasks, nextRef, findBrand } from '../src/db.js';
import { createTaskService } from '../src/tasks.js';
import { WAIT, kept, quiet, seed, settling, setup, until } from './helpers.js';

test('seed imports once with brands, tags and all its routines', () => {
  const { db } = setup();
  assert.equal(db.prepare('SELECT COUNT(*) n FROM brands').get().n, 5);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM tags WHERE kind = 'brand'").get().n, 5);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM task_types').get().n, 2);
  assert.equal(db.prepare("SELECT 1 FROM tags WHERE name = 'Press'").get(), undefined); // a client, event or site is a project
  assert.equal(db.prepare("SELECT p.name FROM type_projects y JOIN projects p ON p.id = y.project_id JOIN task_types tt ON tt.id = y.type_id WHERE tt.cron_job_id = '000000000002'").get().name, 'Press');
  assert.equal(db.prepare("SELECT p.name FROM type_projects y JOIN projects p ON p.id = y.project_id JOIN task_types tt ON tt.id = y.type_id WHERE tt.cron_job_id = '000000000001'").get().name, 'Other');
  assert.equal(importSeed(db, seed), false);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM task_types').get().n, 2);
});

test('refs count per brand', () => {
  const { db } = setup();
  const sc = findBrand(db, 'SC');
  const efs = findBrand(db, 'Harbour Coffee');
  assert.equal(nextRef(db, sc.id), 'SC-1');
  assert.equal(nextRef(db, sc.id), 'SC-2');
  assert.equal(nextRef(db, efs.id), 'HC-1');
});

test('task_create files with a brand and tags, creates the session and starts a run with the brief', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const r = await tasks.create({ brand: 'sc', tags: ['seo', 'Brand new client'], title: 'Check prices', brief: 'Please check prices' });
  assert.deepEqual(r, { ref: 'SC-1', url: 'https://app.test/t/SC-1', tags: ['Sample Co', 'SEO'], project: 'Brand new client' });
  const task = getTask(db, 'SC-1');
  assert.deepEqual(task.tags.map((x) => [x.name, x.kind]), [['Sample Co', 'brand'], ['SEO', 'work']]);
  assert.equal(task.project.name, 'Brand new client');
  assert.equal(task.status, 'working');
  // The app chooses the session id when it files the task and makes the session under it, titled
  // with the ref, before the first run.
  assert.match(task.session_id, /^ttu-task-[0-9a-f-]{36}$/);
  assert.deepEqual(adapter.sessions, [{ id: task.session_id, title: 'SC-1 Check prices' }]);
  assert.equal(task.session_pending, 0);
  assert.equal(adapter.runs.length, 1);
  assert.equal(adapter.runs[0].input, 'Please check prices');
  assert.equal(adapter.runs[0].sessionId, task.session_id);
  assert.match(adapter.runs[0].instructions, /task SC-1 "Check prices" \(tags: Sample Co, SEO; project: Brand new client\)/);
  assert.match(adapter.runs[0].instructions, /add_tags/);
  assert.ok(tasks.activeRun(task.id));
});

test('task_create with start=false does not start a run; unknown brand fails', async (t) => {
  const { adapter, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'HC', project: 'Shop', title: 'x', brief: 'y', start: false });
  assert.equal(adapter.runs.length, 0);
  await assert.rejects(tasks.create({ brand: 'Nope', project: 'x', title: 'x', brief: 'y' }), /Unknown brand/);
});

test('task_update: needs_you requires needs, alerts on Needs you and Ready for review only (approving to Done is quiet)', async (t) => {
  const { tasks, sent } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'Write post', brief: 'b', start: false });
  assert.throws(() => tasks.update('SC-1', { status: 'needs_you' }), /needs is required/);
  // An over-long or multi-line needs is refused with the limit, the actual length and the rule that tripped.
  assert.throws(() => tasks.update('SC-1', { status: 'needs_you', needs: 'x'.repeat(1116) }), /needs is 1,116 characters; the limit is 300\..*move the explanation, links and any draft into context/is);
  assert.throws(() => tasks.update('SC-1', { status: 'needs_you', needs: 'a\nb\nc' }), /needs has 2 line breaks; it must be one line\./);

  tasks.update('SC-1', { summary: 'Drafting' });
  assert.equal(sent.length, 0);
  const r = tasks.update('SC-1', { status: 'needs_you', needs: 'Approve the draft' });
  assert.equal(r.status_label, 'Needs you');
  assert.deepEqual(sent, ['Write post needs you: Approve the draft\nhttps://app.test/t/SC-1']);
  tasks.update('SC-1', { summary: 'still waiting on approval' });
  assert.equal(sent.length, 1);
  tasks.update('SC-1', { status: 'review', summary: 'Published', result: 'https://x.test/post', purpose: 'Wanted: the post live. Now: live.' });
  assert.equal(sent[1], 'Write post is ready for your review: Published\nhttps://app.test/t/SC-1');
  assert.equal(tasks.update('SC-1', {}).needs, '');
  assert.equal(tasks.approve('SC-1').status, 'done');
  assert.equal(sent.length, 2);
});

test('task_update: a needs of exactly the limit is accepted', async (t) => {
  const { tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'Write post', brief: 'b', start: false });
  assert.equal(tasks.update('SC-1', { status: 'needs_you', needs: 'x'.repeat(300) }).status, 'needs_you');
});

test('task_list filters by brand, status and query', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'Alpha', brief: 'b', start: false });
  await tasks.create({ brand: 'HC', project: 'Shop', title: 'Beta', brief: 'b', start: false });
  tasks.update('HC-1', { status: 'done' });
  assert.deepEqual(listTasks(db, { brand: 'SC' }).map((x) => x.ref), ['SC-1']);
  assert.deepEqual(listTasks(db, { status: 'done' }).map((x) => x.ref), ['HC-1']);
  assert.deepEqual(listTasks(db, { query: 'alph' }).map((x) => x.ref), ['SC-1']);
  assert.deepEqual(listTasks(db, { brand: 'SC', project: 'Content' }).map((x) => x.ref), ['SC-1']);
});

test('a message while a run is going is queued, then sent as the next run', async (t) => {
  const { adapter, tasks, db } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'T', brief: 'start' });
  const q = await tasks.message('SC-1', 'also do this', { via: 'Telegram' });
  assert.equal(q.queued, true);
  assert.equal(adapter.runs.length, 1);
  tasks.update('SC-1', { status: 'waiting', ...WAIT() });
  adapter.status.run_1 = { status: 'completed' };
  await until(() => adapter.runs.length === 2);
  assert.equal(adapter.runs[1].input, '[Relayed from Telegram] also do this');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM queued').get().n, 0);
  assert.equal(getTask(db, 'SC-1').status, 'working');
});

test('messages sent at the same moment go together in one run; later ones queue behind it, in order', async (t) => {
  const { adapter, tasks, db } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'T', brief: 'b', start: false });
  // Starting a run takes a moment, as it does for real.
  const start = adapter.startRun;
  adapter.startRun = async (a) => {
    await new Promise((r) => setTimeout(r, 30));
    return start(a);
  };
  const rs = await Promise.all(['one', 'two', 'three'].map((m) => tasks.message('SC-1', m)));
  assert.deepEqual(rs.map((r) => r.queued), [false, false, false]);
  assert.deepEqual(adapter.runs.map((r) => r.input), ['one\n\ntwo\n\nthree']);
  // While it runs, more messages wait in order; when it ends they go together as the next run.
  assert.equal((await tasks.message('SC-1', 'four')).queued, true);
  assert.equal((await tasks.message('SC-1', 'five')).queued, true);
  assert.deepEqual(tasks.queuedFor(getTask(db, 'SC-1').id).map((q) => q.text), ['four', 'five']);
  adapter.status.run_1 = { status: 'completed' };
  await until(() => adapter.runs.length === 2);
  assert.equal(adapter.runs[1].input, 'four\n\nfive');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM queued').get().n, 0);
});

test('when the assistant cannot take a message yet, it is answered as queued at once and kept until a run starts', async (t) => {
  const { db, adapter } = setup();
  const tasks = createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10, quickMs: 40 });
  settling(tasks);
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'T', brief: 'b', start: false });
  // At its limit of runs: starting keeps being refused for a while, then gives up.
  let refuse;
  adapter.startRun = () => new Promise((_, no) => (refuse = no));
  const t0 = Date.now();
  const r = await kept(tasks.message('SC-1', 'hello')); // the start is held: only the reply timer settles it
  assert.equal(r.queued, true);
  assert.ok(Date.now() - t0 < 1000);
  assert.deepEqual(tasks.queuedFor(getTask(db, 'SC-1').id).map((q) => q.text), ['hello']);
  refuse(new Error('Too many concurrent runs'));
  await until(() => getTask(db, 'SC-1').status === 'needs_you');
  // Not lost: still waiting, in its place, for the next start.
  assert.deepEqual(tasks.queuedFor(getTask(db, 'SC-1').id).map((q) => q.text), ['hello']);
  assert.match(getTask(db, 'SC-1').needs, /could not start/);
});

test('a message with nothing running starts a run and sets the task back to Working', async (t) => {
  const { adapter, tasks, db } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'T', brief: 'b', start: false });
  tasks.update('SC-1', { status: 'needs_you', needs: 'Pick one' });
  const r = await tasks.message('SC-1', 'Option B');
  assert.equal(r.queued, false);
  assert.equal(adapter.runs[0].input, 'Option B');
  assert.equal(getTask(db, 'SC-1').status, 'working');
  assert.equal(getTask(db, 'SC-1').needs, '');
});

test('the app\'s stalled-task question: Close it closes the task straight away (the owner decided); Carry on goes to the session', async (t) => {
  const { db, adapter, tasks, sent } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Quiet one', brief: 'b', start: false });
  await tasks.create({ brand: 'SC', title: 'Quiet two', brief: 'b', start: false });
  const needs = 'Nothing is running on this. Carry on, or close it?';
  for (const ref of ['SC-1', 'SC-2']) tasks.update(ref, { status: 'needs_you', summary: 'Stalled', needs, options: ['Carry on', 'Close it'], system: true });
  sent.length = 0;
  const r = await tasks.message('SC-1', 'Close it');
  assert.equal(r.closed, true);
  assert.equal(getTask(db, 'SC-1').status, 'done');
  assert.equal(adapter.runs.length, 0);
  assert.equal(sent.length, 0);
  await tasks.message('SC-2', 'Carry on');
  assert.equal(getTask(db, 'SC-2').status, 'working');
  assert.equal(adapter.runs.length, 1);
  // A typed "close it" on an assistant's own question is just a message.
  tasks.update('SC-2', { status: 'needs_you', needs: 'Close the ticket?', options: ['Close it', 'Keep it'] });
  await tasks.message('SC-2', 'Close it');
  assert.equal(getTask(db, 'SC-2').status, 'working');
});

test('a message on a Done task reopens it as Working and goes to its own session', async (t) => {
  const { adapter, tasks, db } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'T', brief: 'b', start: false });
  tasks.update('SC-1', { status: 'done', result: 'ok' });
  const r = await tasks.message('SC-1', 'one more thing');
  assert.equal(r.queued, false);
  assert.equal(getTask(db, 'SC-1').status, 'working');
  const last = adapter.runs.at(-1);
  assert.equal(last.input, 'one more thing');
  assert.equal(last.sessionId, getTask(db, 'SC-1').session_id);
  assert.ok(last.sessionId);
});

test('failed run gets one continuation; a second failure sets Needs you and alerts', async (t) => {
  const { adapter, tasks, db, sent } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'T', brief: 'b' });
  adapter.status.run_1 = { status: 'failed', error: 'boom' };
  await until(() => adapter.runs.length === 2);
  assert.equal(adapter.runs[1].input, '[TechTeamUp] The previous run ended with boom; continue the task.');
  adapter.status.run_2 = { status: 'interrupted', error: 'Gateway shutdown interrupted the run.' };
  await until(() => getTask(db, 'SC-1').status === 'needs_you');
  assert.equal(adapter.runs.length, 2);
  assert.equal(getTask(db, 'SC-1').needs, "Assistant's run failed: Gateway shutdown interrupted the run.");
  assert.match(sent[0], /^T needs you: Assistant's run failed/);
});

test('a completed run that leaves the task Working gets one nudge run', async (t) => {
  const { adapter, tasks, db } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'T', brief: 'b' });
  adapter.status.run_1 = { status: 'completed' };
  await until(() => adapter.runs.length === 2);
  assert.match(adapter.runs[1].input, /still marked Working/);
  adapter.status.run_2 = { status: 'completed' };
  await until(() => db.prepare("SELECT status FROM task_runs WHERE run_id = 'run_2'").get().status === 'completed');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(adapter.runs.length, 2);
});

test('a completed run with a correct status starts nothing', async (t) => {
  const { adapter, tasks, db } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'T', brief: 'b' });
  tasks.update('SC-1', { status: 'done', result: 'ok' });
  adapter.status.run_1 = { status: 'completed' };
  await until(() => db.prepare("SELECT status FROM task_runs WHERE run_id = 'run_1'").get().status === 'completed');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(adapter.runs.length, 1);
});

test('the project parameter files the task in that project (generic names: the brand\'s Other)', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'LL', project: 'New client', title: 'a', brief: 'b', start: false });
  await tasks.create({ brand: 'll', project: 'new client', title: 'c', brief: 'd', start: false });
  await tasks.create({ brand: 'LL', project: 'Unsorted', title: 'e', brief: 'f', start: false });
  assert.deepEqual(listTasks(db, { project: 'New client' }).map((x) => x.ref).sort(), ['LL-1', 'LL-2']);
  assert.deepEqual(getTask(db, 'LL-3').tags.map((x) => x.name), ['Lumen Lighting']);
  assert.equal(getTask(db, 'LL-3').project.name, 'Other');
});

test('answer options: set with Needs you, cleared when the owner answers or the status moves on', async (t) => {
  const { tasks, db } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'T', brief: 'b', start: false, request: 'Please write a post' });
  assert.equal(getTask(db, 'SC-1').request, 'Please write a post');
  assert.throws(() => tasks.update('SC-1', { status: 'needs_you', needs: 'Pick one', options: ['Only one'] }), /2 to 4/);
  const r = tasks.update('SC-1', { status: 'needs_you', needs: 'Pick one', options: ['Approve', 'Decline'] });
  assert.deepEqual(r.options, ['Approve', 'Decline']);
  await tasks.message('SC-1', 'Approve');
  assert.deepEqual(tasks.publicTask(getTask(db, 'SC-1')).options, []);
  tasks.update('SC-1', { status: 'needs_you', needs: 'Again?', options: ['Yes', 'No'] });
  tasks.update('SC-1', { status: 'done', result: 'ok' });
  assert.deepEqual(tasks.publicTask(getTask(db, 'SC-1')).options, []);
});

test('long titles are trimmed (full text kept in the brief); a refused create uses no ref; Hermes refusing the session is the task\'s Needs you', async (t) => {
  const { tasks, adapter, db } = setup();
  t.after(() => tasks.stop());
  const long = 'A '.repeat(150).trim();
  const r = await tasks.create({ brand: 'SC', project: 'Content', title: long, brief: 'Do it', start: false });
  const task = getTask(db, r.ref);
  assert.ok(task.title.length <= 100 && task.title.endsWith('…'));
  assert.match(task.brief, /^Full title: A A A/);
  assert.match(task.brief, /Do it$/);
  assert.ok(adapter.sessions.every((s) => s.title.length <= 100));
  // Refused before anything is saved: no ref used.
  await assert.rejects(tasks.create({ brand: 'Nope', title: 'x', brief: 'b' }), /Unknown brand/);
  await assert.rejects(tasks.create({ brand: 'SC', title: '  ', brief: 'b' }), /title is required/);
  // Hermes refusing the session (not just unreachable) comes after the task is saved and answered:
  // the task itself says it could not start, with the reason.
  adapter.createSession = async () => {
    throw new Error('Hermes POST /api/sessions -> 400: refused');
  };
  const failed = await tasks.create({ brand: 'SC', project: 'Content', title: 'Will fail', brief: 'b' });
  assert.equal(failed.ref, 'SC-2');
  const f = getTask(db, 'SC-2');
  assert.equal(f.status, 'needs_you');
  assert.match(f.needs, /could not start this task: .*refused/);
  assert.equal(f.session_pending, 1);
  assert.equal(f.start_pending, 0);
  delete adapter.createSession;
  const { createSession } = (await import('./helpers.js')).fakeAgent();
  adapter.createSession = createSession;
  const next = await tasks.create({ brand: 'SC', project: 'Content', title: 'After the failure', brief: 'b', start: false });
  assert.equal(next.ref, 'SC-3');
  // The owner's next word on the failed task makes its session and starts it.
  await tasks.message('SC-2', 'Carry on');
  await until(() => adapter.runs.length === 1);
  assert.equal(getTask(db, 'SC-2').session_pending, 0);
  assert.equal(adapter.runs[0].sessionId, f.session_id);
});

test('notify=false records status changes without alerting', async (t) => {
  const { tasks, sent } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'Backfilled', brief: 'b', start: false, notify: false });
  tasks.update('SC-1', { status: 'done', result: 'done earlier' });
  await tasks.create({ brand: 'SC', project: 'Content', title: 'Normal', brief: 'b', start: false });
  tasks.update('SC-2', { status: 'done', result: 'ok', notify: false });
  assert.equal(sent.length, 0);
  tasks.update('SC-2', { status: 'needs_you', needs: 'Look' });
  assert.equal(sent.length, 1);
  tasks.update('SC-1', { status: 'needs_you', needs: 'Now tell me', notify: true });
  assert.equal(sent.length, 2);
});

test('decisions: context + action with Needs you, validation, cleared on answer and on status change', async (t) => {
  const { tasks, db } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'Email', brief: 'b', start: false });
  const email = 'From: a@x.test\nTo: b@x.test\nSubject: Hello\n\nThe body, exactly as it will go.';
  assert.throws(() => tasks.update('SC-1', { status: 'waiting', ...WAIT(), action: 'Send the email' }), /action only goes with status needs_you/);
  assert.throws(() => tasks.update('SC-1', { status: 'needs_you', needs: `Send this?\n\n${email}` }), /needs has 6 line breaks.*Move the explanation, links and any draft into context/);
  assert.throws(() => tasks.update('SC-1', { status: 'needs_you', needs: 'Send it?', action: 'Send the email', options: ['Yes', 'No'] }), /action or options, not both/);
  const r = tasks.update('SC-1', { status: 'needs_you', needs: 'Send this draft?', context: email, action: 'Send the email' });
  assert.equal(r.context, email);
  assert.equal(r.action, 'Send the email');
  tasks.update('SC-1', { summary: 'Draft ready' });
  assert.equal(getTask(db, 'SC-1').action, 'Send the email');
  // A later choice question replaces the action.
  tasks.update('SC-1', { needs: 'Which subject?', options: ['Hello', 'Hi'] });
  assert.equal(getTask(db, 'SC-1').action, '');
  tasks.update('SC-1', { needs: 'Send this draft?', action: 'Send the email' });
  assert.equal(tasks.publicTask(getTask(db, 'SC-1')).options.length, 0);
  // The owner answering clears the decision.
  await tasks.message('SC-1', 'Go ahead: Send the email');
  assert.equal(getTask(db, 'SC-1').context, '');
  assert.equal(getTask(db, 'SC-1').action, '');
  // Moving on from Needs you clears it too.
  tasks.update('SC-1', { status: 'needs_you', needs: 'Again?', context: email, action: 'Send the email' });
  tasks.update('SC-1', { status: 'done', result: 'sent' });
  assert.equal(getTask(db, 'SC-1').context, '');
});

test('live steps keep the time Hermes gave each event, even when the stream is replayed after a restart', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const happened = Date.parse('2026-10-21T15:40:00Z') / 1000;
  adapter.streamRun = (id, onEvent, signal) => {
    onEvent({ event: 'tool.started', tool: 'terminal', preview: 'ls', timestamp: happened });
    onEvent({ event: 'message.delta', delta: 'hi' });
    return new Promise((resolve) => signal.addEventListener('abort', resolve));
  };
  const before = Date.now();
  await tasks.create({ brand: 'sc', title: 'Times', brief: 'b' });
  const task = getTask(db, 'SC-1');
  await until(() => tasks.liveEvents(task.id)?.events.length === 2);
  const [a, b] = tasks.liveEvents(task.id).events;
  assert.equal(a.at, happened * 1000);
  assert.ok(b.at >= before && b.at <= Date.now());
  assert.ok(tasks.liveEvents(task.id).startedAt >= before);
});
