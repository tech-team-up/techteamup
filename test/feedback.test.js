import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask } from '../src/db.js';
import { classifyAnswer, afterAnswer, afterEntries, listFeedback } from '../src/feedback.js';
import { parseTranscript } from '../src/timeline.js';
import { setup } from './helpers.js';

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
