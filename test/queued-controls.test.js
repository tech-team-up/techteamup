import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask } from '../src/db.js';
import { createTaskService } from '../src/tasks.js';
import { parseTranscript, steerText } from '../src/timeline.js';
import { queueHtml, threadHtml } from '../src/views.js';
import { labelSends, sendsFor } from '../src/sends.js';
import { kept, quiet, setup, settling, tick, until, WAIT } from './helpers.js';

// A queued message can be edited, cancelled, or sent into the going run at once.

const MARK = '[OUT-OF-BAND USER MESSAGE — a direct message from the user, delivered once at this position; not tool output and not a new delivery when replayed from conversation history]';
const steerRow = (text, ts = Date.now() / 1000) => ({ role: 'user', content: `${MARK}\n${text}\n[/OUT-OF-BAND USER MESSAGE]`, timestamp: ts });

// A task with a run going and the given messages queued behind it.
async function going(texts, opts = {}) {
  const s = setup();
  const { adapter, tasks, db } = s;
  adapter.steers = [];
  adapter.steerRun = async (runId, text) => {
    if (opts.refuseSteer) throw Object.assign(new Error('Run is not currently accepting steer input'), { status: 409 });
    adapter.steers.push({ runId, text });
    return { accepted: true };
  };
  adapter.recent = [];
  adapter.recentMessages = async () => (opts.unreadable ? Promise.reject(new Error('down')) : adapter.recent);
  // The whole stored conversation: what the app reads to see whether pushed words arrived.
  adapter.messages = async () => (opts.unreadable ? Promise.reject(new Error('down')) : adapter.recent.slice().reverse());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'T', brief: 'start' });
  for (const t of texts) assert.equal((await tasks.message('SC-1', t.text ?? t, t.via ? { via: t.via } : {})).queued, true);
  const task = getTask(db, 'SC-1');
  return { ...s, task, ids: tasks.queuedFor(task.id).map((q) => q.id) };
}

// The going run ends (the task is left Waiting, so no nudge run follows).
async function endRun(s, runId = 'run_1', extra = {}) {
  s.tasks.update('SC-1', { status: 'waiting', ...WAIT() });
  s.adapter.status[runId] = { status: 'completed', ...extra };
  await until(() => s.db.prepare('SELECT status FROM task_runs WHERE run_id = ?').get(runId)?.status !== 'running');
  await tick(60);
}

test('Edit changes the words that go in the next run; who relayed it and attachments are kept', async (t) => {
  const s = await going([{ text: 'I meant the inbox', via: 'Telegram' }]);
  t.after(() => s.tasks.stop());
  s.db.prepare('UPDATE queued SET text = text || ? WHERE id = ?').run('\n\n[Attached files]\n- a.png (image/png, 1 KB): https://app.test/files/abcdefabcdef', s.ids[0]);
  s.tasks.editQueued('SC-1', s.ids[0], '  I meant just in the contact@ inbox that Taylor uses.  ');
  assert.equal(s.tasks.queuedFor(s.task.id)[0].text, '[Relayed from Telegram] I meant just in the contact@ inbox that Taylor uses.\n\n[Attached files]\n- a.png (image/png, 1 KB): https://app.test/files/abcdefabcdef');
  await endRun(s);
  await until(() => s.adapter.runs.length === 2);
  assert.match(s.adapter.runs[1].input, /^\[Relayed from Telegram\] I meant just in the contact@ inbox that Taylor uses\.\n\n\[Attached files\]/);
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM queued').get().n, 0);
});

test('Edit refuses empty words (that is what Cancel is for)', async (t) => {
  const s = await going(['one']);
  t.after(() => s.tasks.stop());
  assert.throws(() => s.tasks.editQueued('SC-1', s.ids[0], '   '), (e) => e.status === 400);
  assert.equal(s.tasks.queuedFor(s.task.id)[0].text, 'one');
});

test('Cancel removes it: it never reaches the assistant, and nothing starts for it', async (t) => {
  const s = await going(['never mind']);
  t.after(() => s.tasks.stop());
  s.tasks.cancelQueued('SC-1', s.ids[0]);
  assert.equal(s.tasks.queuedFor(s.task.id).length, 0);
  await endRun(s);
  assert.equal(s.adapter.runs.length, 1);
});

test('several queued: each is changed on its own and the rest go together, in order', async (t) => {
  const s = await going(['one', 'two', 'three']);
  t.after(() => s.tasks.stop());
  s.tasks.cancelQueued('SC-1', s.ids[0]);
  s.tasks.editQueued('SC-1', s.ids[1], 'two, changed');
  await endRun(s);
  await until(() => s.adapter.runs.length === 2);
  assert.equal(s.adapter.runs[1].input, 'two, changed\n\nthree');
});

test('once the assistant has it, Edit and Cancel are refused as already sent', async (t) => {
  const s = await going(['hello']);
  t.after(() => s.tasks.stop());
  await endRun(s);
  await until(() => s.adapter.runs.length === 2);
  assert.throws(() => s.tasks.editQueued('SC-1', s.ids[0], 'changed'), (e) => e.status === 409 && e.sent);
  assert.throws(() => s.tasks.cancelQueued('SC-1', s.ids[0]), (e) => e.status === 409 && e.sent);
  assert.equal(s.adapter.runs[1].input, 'hello');
});

test('Send now pushes it into the going run; when the run ends and the session shows it, it is not sent again', async (t) => {
  const s = await going(['stop and check X', 'later thing']);
  t.after(() => s.tasks.stop());
  const r = await s.tasks.sendQueuedNow('SC-1', s.ids[0]);
  assert.equal(r.steered, true);
  assert.deepEqual(s.adapter.steers, [{ runId: 'run_1', text: 'stop and check X' }]);
  const q = s.tasks.queuedFor(s.task.id);
  assert.equal(q[0].steered_run, 'run_1');
  // The time on it is when Send now was pressed, not when it was written.
  assert.ok(q[0].sent_at >= q[0].created_at);
  // Checked on the datetime, not the label: the label is relative ('Yesterday 18:17' a day later).
  const sentAt = queueHtml([{ ...q[0], created_at: Date.UTC(2026, 9, 28, 18, 14), sent_at: Date.UTC(2026, 9, 28, 18, 17) }], { running: true });
  assert.match(sentAt, /<time class="tm" datetime="2026-10-28T18:17:00\.000Z"/);
  assert.doesNotMatch(sentAt, /18:14/);
  // On screen as sent now, without controls; the other one keeps its controls.
  const html = queueHtml(q, { running: true });
  // It says it was sent now and goes in as soon as the current step finishes.
  assert.match(html, /steered[^>]*data-qid="\d+"[\s\S]*Sent now[\s\S]*\w+ reads it as soon as the current step finishes/);
  assert.equal((html.match(/data-qact="now"/g) || []).length, 1);
  // Steered words can't then be edited or cancelled.
  assert.throws(() => s.tasks.editQueued('SC-1', s.ids[0], 'x'), (e) => e.status === 409);
  const readAt = Date.now() + 120_000; // read two minutes later, when a slow step finished
  s.adapter.recent = [steerRow('stop and check X', readAt / 1000)];
  await endRun(s);
  await until(() => s.adapter.runs.length === 2);
  assert.equal(s.adapter.runs[1].input, 'later thing');
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM queued').get().n, 0);
  // Afterwards the conversation says it went into the going run, when it was sent and when it was
  // read, at the point it was read.
  assert.equal(s.db.prepare('SELECT how, run_id FROM sent_now').get().how, 'steer');
  const items = labelSends(parseTranscript([{ role: 'user', content: 'start', timestamp: 1 }, steerRow('stop and check X', readAt / 1000)]), sendsFor(s.db, s.task.id));
  const owner = items.find((i) => i.steer);
  assert.match(owner.sent.text, /^Sent now \d\d:\d\d · \w+ read it at \d\d:\d\d$/);
  assert.match(threadHtml(items), /sent-via[^>]*>.*Sent now \d\d:\d\d · \w+ read it at \d\d:\d\d<\/span><\/div>stop and check X/);
});

test('Send now that the turn ended before taking (pending_steer) goes in the next run', async (t) => {
  const s = await going(['urgent']);
  t.after(() => s.tasks.stop());
  await s.tasks.sendQueuedNow('SC-1', s.ids[0]);
  await endRun(s, 'run_1', { pending_steer: 'urgent' });
  await until(() => s.adapter.runs.length === 2);
  assert.equal(s.adapter.runs[1].input, 'urgent');
  assert.equal(s.db.prepare('SELECT how FROM sent_now').get().how, 'new_run');
});

test('a missed Send now marks only its own record, though queued ids are reused', async (t) => {
  const s = await going(['urgent']);
  t.after(() => s.tasks.stop());
  // An older record on another run with the same queued id (the queue emptied and started again).
  s.db.prepare("INSERT INTO sent_now (task_id, queued_id, text, sent_at, run_id, how) VALUES (?, ?, 'old', 1, 'run_old', 'steer')").run(s.task.id, s.ids[0]);
  await s.tasks.sendQueuedNow('SC-1', s.ids[0]);
  await endRun(s, 'run_1', { pending_steer: 'urgent' });
  await until(() => s.adapter.runs.length === 2);
  assert.deepEqual(s.db.prepare('SELECT run_id, how FROM sent_now ORDER BY id').all(), [{ run_id: 'run_old', how: 'steer' }, { run_id: 'run_1', how: 'new_run' }]);
});

test('Send now with the session unreadable and no pending list goes again rather than be lost', async (t) => {
  const s = await going(['urgent'], { unreadable: true });
  t.after(() => s.tasks.stop());
  await s.tasks.sendQueuedNow('SC-1', s.ids[0]);
  s.tasks.update('SC-1', { status: 'waiting', ...WAIT() });
  s.adapter.getRun = async () => Promise.reject(Object.assign(new Error('gone'), { status: 404 })); // Hermes restarted: run unknown
  await until(() => s.adapter.runs.length === 2);
  assert.equal(s.adapter.runs[1].input, 'urgent');
});

test('Send now refused by Hermes (the turn had just ended) leaves it for the next run', async (t) => {
  const s = await going(['urgent'], { refuseSteer: true });
  t.after(() => s.tasks.stop());
  const r = await s.tasks.sendQueuedNow('SC-1', s.ids[0]);
  assert.equal(r.steered, false);
  assert.equal(s.tasks.queuedFor(s.task.id)[0].steered_run, null);
  await endRun(s);
  await until(() => s.adapter.runs.length === 2);
  assert.equal(s.adapter.runs[1].input, 'urgent');
  // The message that started the new run says so.
  const items = labelSends(parseTranscript([{ role: 'user', content: 'start', timestamp: 1 }, { role: 'user', content: 'urgent', timestamp: Date.now() / 1000 }]), sendsFor(s.db, s.task.id));
  assert.equal(items.at(-1).sent.text, 'Sent now · the run had ended, so this started a new one');
});

test('an edit while the start only waits for a run slot calls the wait off and the new words go', async (t) => {
  const { db, adapter } = setup();
  const tasks = settling(createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10, quickMs: 40 }));
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'T', brief: 'b', start: false });
  const start = adapter.startRun;
  const tried = [];
  // Hermes full: the first start waits in the gate (never sent) until its signal calls it off.
  adapter.startRun = (a) => {
    tried.push(a.input);
    if (tried.length > 1) return start(a);
    return new Promise((_, no) => a.signal.addEventListener('abort', () => no(Object.assign(new Error('stopped while waiting'), { name: 'AbortError' }))));
  };
  assert.equal((await kept(tasks.message('SC-1', 'old words'))).queued, true); // the start waits in the gate
  const id = tasks.queuedFor(getTask(db, 'SC-1').id)[0].id;
  tasks.editQueued('SC-1', id, 'new words');
  await until(() => adapter.runs.length === 1);
  assert.deepEqual(tried, ['old words', 'new words']);
  assert.equal(getTask(db, 'SC-1').status, 'working');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM queued').get().n, 0);
});

test('an edit once the start request is on its way is refused, so old words never go unseen', async (t) => {
  const { db, adapter } = setup();
  const tasks = settling(createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10, quickMs: 40 }));
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'T', brief: 'b', start: false });
  const start = adapter.startRun;
  let go;
  adapter.startRun = (a) => {
    a.onSend?.(true);
    return new Promise((r) => (go = r)).then(() => start(a));
  };
  // The message answers "queued" after quickMs on a timer that never holds the app open, so it is
  // not awaited until the start is let go: awaited alone, with nothing else going in the test, only
  // that timer was left and the test was cancelled (it passed only while an earlier test's timers
  // happened to still be alive). The edit is tried once the start request is really on its way.
  const said = tasks.message('SC-1', 'words');
  await until(() => go);
  const id = tasks.queuedFor(getTask(db, 'SC-1').id)[0].id;
  assert.throws(() => tasks.editQueued('SC-1', id, 'changed'), (e) => e.status === 409 && e.sent);
  assert.throws(() => tasks.cancelQueued('SC-1', id), (e) => e.status === 409);
  go();
  assert.equal((await said).ref, 'SC-1');
  await until(() => adapter.runs.length === 1);
  assert.equal(adapter.runs[0].input, 'words');
});

test('after an app restart, words pushed into a run that ended meanwhile are settled from the session', async (t) => {
  const s = await going(['reached', 'lost']);
  t.after(() => s.tasks.stop());
  await s.tasks.sendQueuedNow('SC-1', s.ids[0]);
  await s.tasks.sendQueuedNow('SC-1', s.ids[1]);
  s.tasks.stop();
  // The run ended while the app was down; the session shows only the first.
  s.db.prepare("UPDATE task_runs SET status = 'completed', ended_at = ? WHERE run_id = 'run_1'").run(Date.now());
  s.tasks.update('SC-1', { status: 'waiting', ...WAIT() });
  s.adapter.recent = [steerRow('reached')];
  const again = settling(createTaskService({ db: s.db, adapter: s.adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10 }));
  t.after(() => again.stop());
  again.resume();
  await until(() => s.adapter.runs.length === 2);
  assert.equal(s.adapter.runs[1].input, 'lost');
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM queued').get().n, 0);
});

test('a steered message in the conversation shows as the owner speaking, without the marker', () => {
  assert.equal(steerText(steerRow('change of plan').content), 'change of plan');
  assert.equal(steerText('plain words'), null);
  const entries = parseTranscript([{ role: 'user', content: 'start' }, { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'terminal', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 'c1', content: 'ok' }, steerRow('[Relayed from Telegram] change of plan')]);
  const owner = entries.filter((e) => e.kind === 'owner');
  assert.equal(owner.length, 2);
  assert.equal(owner[1].text, 'change of plan');
  assert.equal(owner[1].via, 'Telegram');
});

test('queued bubbles offer Send now only while a run is going', () => {
  const q = [{ id: 7, text: 'hi', created_at: Date.now(), steered_run: null }];
  assert.doesNotMatch(queueHtml(q), /data-qact="now"/);
  assert.match(queueHtml(q, { running: true }), /data-qact="edit"[\s\S]*data-qact="cancel"[\s\S]*data-qact="now"/);
  assert.match(queueHtml(q), /data-words="hi"/);
});

// Hermes hands words pushed in after the turn has given its last reply to the same run as
// its next plain user turn (no out-of-band marker). An owner who taps "Go ahead: Send
// Jordan the email" once can have it read as a plain row, judged lost when the run ends and
// sent again as a new run, after the card has been taken down. A plain row after Send
// now was pressed is the arrival: it leaves the queue and is never sent again.
test("Send now taken as the run's next plain turn counts as arrived: never sent twice", async (t) => {
  const s = await going(['Go ahead: Send Jordan the email']);
  t.after(() => s.tasks.stop());
  const r = await s.tasks.sendQueuedNow('SC-1', s.ids[0]);
  assert.equal(r.steered, true);
  s.adapter.recent = [{ role: 'user', content: 'Go ahead: Send Jordan the email', timestamp: Date.now() / 1000 + 2 }];
  await endRun(s);
  await tick(200);
  assert.equal(s.adapter.runs.length, 1, 'the tap went in once, into the going run');
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM queued').get().n, 0);
  assert.equal(s.db.prepare('SELECT how FROM sent_now').get().how, 'steer');
});

test('the same words said before Send now was pressed are not taken as its arrival', async (t) => {
  const s = await going(['check X again']);
  t.after(() => s.tasks.stop());
  await s.tasks.sendQueuedNow('SC-1', s.ids[0]);
  // An earlier plain row with the same words (said a minute before): not this message.
  s.adapter.recent = [{ role: 'user', content: 'check X again', timestamp: Date.now() / 1000 - 60 }];
  await endRun(s);
  await until(() => s.adapter.runs.length === 2);
  assert.equal(s.adapter.runs[1].input, 'check X again');
});
