import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getTask, openDb } from '../src/db.js';
import { classifyAnswer, afterAnswer, afterEntries, listFeedback } from '../src/feedback.js';
import { parseTranscript } from '../src/timeline.js';
import { createHermes } from '../src/agents/hermes/client.js';
import { quiet, setup } from './helpers.js';

test('classifyAnswer: action questions', () => {
  const q = { action: 'Send the email' };
  assert.deepEqual(classifyAnswer(q, 'Go ahead: Send the email'), { outcome: 'accepted', kind: 'positive', answer: 'Send the email' });
  assert.equal(classifyAnswer(q, 'yes please').outcome, 'accepted');
  assert.equal(classifyAnswer(q, 'Go ahead.').outcome, 'accepted');
  assert.deepEqual(classifyAnswer(q, "I'll do it myself: Send the email"), { outcome: 'took_over', kind: 'neutral', answer: 'Send the email' });
  assert.deepEqual(classifyAnswer(q, 'Cut the second paragraph first'), { outcome: 'replied', kind: 'mildly_negative', answer: null });
  assert.equal(classifyAnswer(q, 'yes but change the subject').outcome, 'replied');
});

test('classifyAnswer: option questions and plain questions', () => {
  const q = { options: ['Approve £180 + VAT', 'Decline'] };
  assert.deepEqual(classifyAnswer(q, 'Decline'), { outcome: 'accepted', kind: 'positive', answer: 'Decline' });
  assert.equal(classifyAnswer(q, '  approve £180 + vat ').answer, 'Approve £180 + VAT');
  assert.equal(classifyAnswer(q, 'yes').outcome, 'replied');
  assert.deepEqual(classifyAnswer({}, 'Use the blue one'), { outcome: 'answered', kind: 'neutral', answer: null });
});

const rows = (db) => db.prepare('SELECT * FROM decisions ORDER BY id').all();

test('each Needs you question is recorded once, with how it was answered', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'A', brief: 'b', start: false });
  await tasks.create({ brand: 'SC', title: 'B', brief: 'b', start: false });
  await tasks.create({ brand: 'SC', title: 'C', brief: 'b', start: false });

  tasks.update('SC-1', { status: 'needs_you', needs: 'Approve the email', context: 'To: x', action: 'Send the email' });
  tasks.update('SC-1', { summary: 'still waiting' }); // same question: no new row
  await tasks.message('SC-1', 'Go ahead: Send the email');

  tasks.update('SC-2', { status: 'needs_you', needs: 'Which supplier?', options: ['North', 'South'] });
  await tasks.message('SC-2', 'Neither, ask a third one', { via: 'Telegram' });

  tasks.update('SC-3', { status: 'needs_you', needs: 'Approve the post', action: 'Publish it' });
  await tasks.message('SC-3', "I'll do it myself: Publish it");

  const r = rows(db);
  assert.equal(r.length, 3);
  assert.deepEqual(r.map((x) => [x.outcome, x.kind, x.answer, x.reply, x.via]), [
    ['accepted', 'positive', 'Send the email', null, 'app'],
    ['replied', 'mildly_negative', null, 'Neither, ask a third one', 'Telegram'],
    ['took_over', 'neutral', 'Publish it', null, 'app'],
  ]);
  assert.equal(r[0].context, 'To: x');
  assert.deepEqual(JSON.parse(r[1].options), ['North', 'South']);
  assert.ok(r.every((x) => x.answered_at >= x.asked_at));
});

test('a question that changes or goes away unanswered is superseded; app failure notices are not questions', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'A', brief: 'b', start: false });
  tasks.update('SC-1', { status: 'needs_you', needs: 'Pick one', options: ['X', 'Y'] });
  tasks.update('SC-1', { status: 'needs_you', needs: 'Pick one', options: ['X', 'Y', 'Z'] });
  tasks.update('SC-1', { status: 'done', result: 'sorted elsewhere' });
  tasks.update('SC-1', { status: 'needs_you', needs: "The assistant's run failed: boom", system: true });
  await tasks.message('SC-1', 'try again');
  assert.deepEqual(rows(db).map((x) => [x.outcome, x.kind]), [['superseded', 'unknown'], ['superseded', 'unknown']]);
});

test('feedback list shows the question, offer, outcome and what followed; mark reviewed', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', tags: ['SEO'], title: 'A', brief: 'b', start: false });
  tasks.update('SC-1', { status: 'needs_you', needs: 'Which supplier?', options: ['North', 'South'] });
  await tasks.message('SC-1', 'Neither');
  const at = db.prepare('SELECT answered_at FROM decisions').get().answered_at / 1000;
  adapter.messagesBySession[getTask(db, 'SC-1').session_id] = [
    { role: 'user', content: 'old', timestamp: at - 100 },
    { role: 'user', content: 'Neither', timestamp: at },
    { role: 'assistant', content: 'Asking a third supplier.', timestamp: at + 1 },
  ];
  const [f] = await tasks.feedback.list({ unreviewed_only: true });
  assert.equal(f.task.ref, 'SC-1');
  assert.deepEqual(f.task.tags, ['Sample Co', 'SEO']);
  assert.deepEqual(f.offered, { options: ['North', 'South'], buttons: ['North', 'South', 'Reply'] });
  assert.equal(f.outcome, 'replied');
  assert.equal(f.reply, 'Neither');
  assert.equal(typeof f.response_seconds, 'number');
  assert.deepEqual(f.after.map((x) => x.text), ['Asking a third supplier.']);
  assert.deepEqual(tasks.feedback.markReviewed([f.id, 999], 'nothing to change'), { reviewed: 1, not_found_or_open: [999] });
  assert.equal((await tasks.feedback.list({ unreviewed_only: true })).length, 0);
  assert.equal((await tasks.feedback.list({})).at(0).review_note, 'nothing to change');
});

test('afterAnswer skips the answer itself and earlier messages', () => {
  const msgs = [
    { role: 'user', content: 'before', timestamp: 1 },
    { role: 'user', content: 'the answer', timestamp: 10 },
    { role: 'assistant', content: '', tool_calls: JSON.stringify([{ id: 'c1', function: { name: 'terminal', arguments: '{"command":"ls"}' } }]), timestamp: 11 },
    { role: 'user', content: 'and another thing', timestamp: 12 },
  ];
  const a = afterAnswer(msgs, 10000);
  assert.equal(a.length, 2);
  assert.equal(a[1].text, 'and another thing');
  assert.match(a[0].did, /ls/);
});

// The review used to read every answered question by re-parsing the whole session, tool results
// and all, back to back without yielding: on real sessions that froze the server for 1-1.6 s.
function feedbackFixture(db, { sessions, perSession }) {
  for (let s = 0; s < sessions; s++) {
    const t = db.prepare('SELECT id FROM tasks WHERE ref = ?').get(`SC-${s + 1}`);
    db.prepare('UPDATE tasks SET session_id = ? WHERE id = ?').run(`sess-${s}`, t.id);
    for (let d = 0; d < perSession; d++) {
      db.prepare("INSERT INTO decisions (task_id, asked_at, needs, context, action, options, answered_at, outcome, kind, answer) VALUES (?, ?, ?, '', '', '[]', ?, 'answered', 'neutral', 'ok')")
        .run(t.id, (100 + d * 10) * 1000, `Q${d}`, (105 + d * 10) * 1000);
    }
  }
}
function counted(n) {
  const reads = { assistant: 0, tool: 0 };
  const msgs = [];
  for (let i = 0; i < n; i++) {
    const ts = 100 + i;
    msgs.push({ role: 'user', content: `answer ${i}`, timestamp: ts });
    msgs.push({
      role: 'assistant',
      get content() {
        reads.assistant++;
        return '';
      },
      tool_calls: JSON.stringify([{ id: `c${i}`, function: { name: 'terminal', arguments: '{"command":"ls"}' } }]),
      timestamp: ts + 0.1,
    });
    msgs.push({
      role: 'tool',
      tool_call_id: `c${i}`,
      get content() {
        reads.tool++;
        return JSON.stringify({ output: '/tmp/a.png https://example.com/x '.repeat(50) });
      },
      timestamp: ts + 0.2,
    });
  }
  return { msgs, reads };
}

test('feedback list parses each session once and never reads tool results it does not show', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'A', brief: 'b', start: false });
  feedbackFixture(db, { sessions: 1, perSession: 6 });
  const { msgs, reads } = counted(80);
  const out = await listFeedback(db, { messages: async () => msgs });
  assert.equal(out.length, 6);
  assert.ok(out.every((f) => f.after.length > 0));
  assert.equal(reads.assistant, 80, 'each assistant message read once for the session, not once per answered question');
  assert.equal(reads.tool, 0, 'tool results are never part of what followed an answer');
});

test('feedback list lets other requests run between sessions', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'A', brief: 'b', start: false });
  await tasks.create({ brand: 'SC', title: 'B', brief: 'b', start: false });
  feedbackFixture(db, { sessions: 2, perSession: 2 });
  let ticked = false;
  setImmediate(() => {
    ticked = true;
  });
  const seen = [];
  await listFeedback(db, {
    messages: (sid) => {
      seen.push([sid, ticked]);
      return Promise.resolve(counted(5).msgs);
    },
  });
  assert.deepEqual(seen, [['sess-0', false], ['sess-1', true]]);
});

test('what followed an answer is the same from the light parse as from the full transcript', () => {
  const steer = '[OUT-OF-BAND USER MESSAGE — a direct message from the user, delivered once at this position; not tool output and not a new delivery when replayed from conversation history]\nalso this\n[/OUT-OF-BAND USER MESSAGE]';
  const msgs = [
    { role: 'user', content: 'before', timestamp: 1 },
    { role: 'user', content: 'the answer', timestamp: 10 },
    {
      role: 'assistant',
      content: 'Checking the files first',
      tool_calls: JSON.stringify([
        { id: 'c1', function: { name: 'terminal', arguments: '{"command":"cd /x && ls -la"}' } },
        { id: 'c2', function: { name: 'tool_call', arguments: JSON.stringify({ calls: [{ name: 'mcp__techteamup__task_update', arguments: { ref: 'SC-1', summary: 's' } }] }) } },
      ]),
      timestamp: 11,
    },
    { role: 'tool', tool_call_id: 'c1', content: JSON.stringify({ output: 'MEDIA: /tmp/x.png', exit_code: 0 }), timestamp: 12 },
    { role: 'tool', tool_call_id: 'orphan', tool_name: 'read_file', content: 'loose result', timestamp: 13 },
    { role: 'user', content: steer, timestamp: 14 },
    { role: 'assistant', content: 'Yes, doing that too.\nMEDIA: /tmp/y.png', timestamp: 15 },
    { role: 'assistant', content: 'Done. See https://example.com/a', timestamp: 16 },
  ];
  const full = afterEntries(parseTranscript(msgs), 10000);
  assert.ok(full.length >= 5);
  assert.deepEqual(afterAnswer(msgs, 10000), full);
});

// 30 Dec 2026: 37 calls at limit 500 re-read every task's whole history each time, only to show what
// followed answers given weeks before. The client holds 150 histories, so more tasks than that meant
// a whole read of every one on every call.
const T0 = 1_790_000_000_000;
const HOUR = 3_600_000;
async function manyAnswered(t, n, { steps = 20, now = T0 + 48 * HOUR } = {}) {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  const brand = db.prepare("SELECT id FROM brands WHERE key = 'SC'").get();
  const task = db.prepare("INSERT INTO tasks (brand_id, ref, title, status, session_id, created_at, updated_at) VALUES (?, ?, 'T', 'done', ?, ?, ?)");
  const q = db.prepare("INSERT INTO decisions (task_id, asked_at, needs, options, answered_at, outcome, kind, answer) VALUES (?, ?, 'Q', '[]', ?, 'answered', 'neutral', 'ok')");
  for (let i = 0; i < n; i++) q.run(task.run(brand.id, `SC-${9000 + i}`, `s${i}`, T0, T0).lastInsertRowid, T0 + i, T0 + 60_000);
  const api = { steps, whole: 0, gone: new Set(), clock: now };
  const fetchImpl = async (url) => {
    const u = new URL(url);
    const id = u.pathname.split('/')[3];
    const offset = Number(u.searchParams.get('offset'));
    if (!offset) api.whole++;
    if (api.gone.has(id)) return Response.json({ error: { code: 'session_not_found' } }, { status: 404 });
    const rows = [{ id: 1, role: 'user', content: 'ok', timestamp: T0 / 1000 + 60 }];
    for (let k = 0; k < api.steps; k++) rows.push({ id: 2 + k, role: 'assistant', content: `step ${k}`, timestamp: T0 / 1000 + 61 + k });
    return Response.json({ data: rows.slice(offset) });
  };
  const hermes = createHermes({ url: 'http://hermes.test', key: 'k', fetchImpl, log: quiet });
  const list = (opts = {}) => listFeedback(db, { limit: 500, messages: (sid) => hermes.messages(sid), now: () => api.clock, ...opts });
  return { db, api, list };
}

test('a caller that does not want what followed reads no history at all', async (t) => {
  const { api, list } = await manyAnswered(t, 5);
  const lean = await list({ after: false });
  assert.equal(api.whole, 0);
  assert.equal(lean.length, 5);
  assert.ok(lean.every((f) => !('after' in f) && !('after_error' in f)));
  const full = await list();
  assert.deepEqual(full.map((f) => { const g = { ...f }; delete g.after; return g; }), lean, 'everything else is the same');
  assert.ok(full.every((f) => f.after.length === 15));
});

test('asked again, what followed more answers than the client holds is not read again', async (t) => {
  const { api, list } = await manyAnswered(t, 200);
  const first = await list();
  assert.equal(api.whole, 200);
  assert.deepEqual(await list(), first, 'the same answer');
  assert.equal(api.whole, 200, 'no history read whole a second time');
});

test('a quiet task with few steps is kept until something happens in it', async (t) => {
  const { db, api, list } = await manyAnswered(t, 1, { steps: 3 });
  assert.equal((await list())[0].after.length, 3);
  await list();
  assert.equal(api.whole, 1);
  // Wakes up again: a turn runs and says more. While it runs and for an hour after, it is read as it is.
  const id = db.prepare('SELECT task_id FROM decisions').get().task_id;
  db.prepare("INSERT INTO task_runs (run_id, task_id, kind, status, created_at) VALUES ('r1', ?, 'message', 'running', ?)").run(id, api.clock);
  api.steps = 5;
  assert.equal((await list())[0].after.length, 5);
  api.steps = 6;
  db.prepare("UPDATE task_runs SET status = 'completed', ended_at = ? WHERE run_id = 'r1'").run(api.clock);
  assert.equal((await list())[0].after.length, 6);
  api.steps = 7; // stored a moment after the turn ended
  assert.equal((await list())[0].after.length, 7);
});

test('fifteen steps are kept whatever the task does next, but not for a different answer', async (t) => {
  const { db, api, list } = await manyAnswered(t, 1);
  await list();
  db.prepare('UPDATE tasks SET updated_at = ?').run(api.clock);
  db.prepare("INSERT INTO task_runs (run_id, task_id, kind, status, created_at) SELECT 'r1', task_id, 'message', 'running', ? FROM decisions").run(api.clock);
  const kept = db.prepare('SELECT * FROM decision_after').all();
  await list();
  assert.deepEqual(db.prepare('SELECT * FROM decision_after').all(), kept);
  // Undo puts the question back; the answer given then is another one, followed by other steps.
  db.prepare('UPDATE decisions SET answered_at = ?').run(T0 + 75_000);
  assert.equal((await list())[0].after[0].text, 'step 12');
});

test('a history the assistant no longer has is asked for once', async (t) => {
  const { api, list } = await manyAnswered(t, 1);
  api.gone.add('s0');
  const [a] = await list();
  assert.match(a.after_error, /session_not_found/);
  assert.deepEqual(await list(), [a]);
  assert.equal(api.whole, 1);
});

test('any other failed read is tried again', async (t) => {
  const { list } = await manyAnswered(t, 1);
  const [a] = await list({ messages: async () => { throw new Error('timed out'); } });
  assert.equal(a.after_error, 'timed out');
  assert.equal((await list())[0].after.length, 15);
});

const said = (content, timestamp, commands = []) => ({ role: 'assistant', content, timestamp, ...(commands.length ? { tool_calls: JSON.stringify(commands.map((command, i) => ({ id: `t${timestamp}-${i}`, function: { name: 'terminal', arguments: JSON.stringify({ command }) } }))) } : {}) });

test('passwords and keys in what followed an answer are hidden, as on the task page, and never kept', async (t) => {
  const { db, list } = await manyAnswered(t, 1);
  const at = T0 / 1000 + 61;
  const messages = async () => [
    { role: 'user', content: 'ok', timestamp: at - 1 },
    said('Signing in with Teapot-91x', at, ['mysql --password=Teapot-91x shop']),
    { role: 'user', content: 'the new password is Kettle-47z', timestamp: at + 1 },
    ...Array.from({ length: 15 }, (_, i) => said(`step ${i}, then Kettle-47z`, at + 2 + i)),
  ];
  const [a] = await list({ messages });
  assert.match(a.after[0].did, /^terminal: mysql --password=\[hidden\] shop/);
  assert.match(a.after[2].text, /^step 0, then \[hidden\]$/, 'nor where it turns up again');
  assert.doesNotMatch(JSON.stringify(a.after), /Teapot|Kettle/);
  const kept = db.prepare('SELECT steps FROM decision_after').all();
  assert.equal(kept.length, 1);
  assert.doesNotMatch(kept[0].steps, /Teapot|Kettle/);
});

test('steps kept before passwords were hidden are wiped from the file at start', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-after-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'a.db');
  let db = openDb(file);
  const brand = db.prepare('SELECT id FROM brands LIMIT 1').get()?.id ?? db.prepare("INSERT INTO brands (key, name) VALUES ('ZZ', 'Z')").run().lastInsertRowid;
  const task = db.prepare("INSERT INTO tasks (brand_id, ref, title, status, created_at, updated_at) VALUES (?, 'ZZ-1', 'T', 'done', 1, 1)").run(brand).lastInsertRowid;
  const q = db.prepare("INSERT INTO decisions (task_id, asked_at, answered_at, outcome) VALUES (?, 1, 2, 'answered')").run(task).lastInsertRowid;
  db.prepare("INSERT INTO decision_after (decision_id, answered_at, version, mark, steps) VALUES (?, 2, 1, '', ?)").run(q, JSON.stringify([{ did: 'mysql --password=Teapot-91x' }]));
  db.close();
  assert.ok(fs.readFileSync(file).includes('Teapot-91x'), 'it was in the file');
  db = openDb(file);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM decision_after').get().n, 0);
  await db.backup(path.join(dir, 'b.db'));
  db.close();
  assert.ok(!fs.readFileSync(path.join(dir, 'b.db')).includes('Teapot-91x'));
});
