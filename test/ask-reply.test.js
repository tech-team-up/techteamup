import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAsk, intakeInstructions } from '../src/ask.js';
import { askThread, getTask } from '../src/db.js';
import { threadHtml } from '../src/views.js';
import { quiet, setup, until } from './helpers.js';

// A straight answer in the Ask box can be replied to. The reply continues the same
// conversation: it runs in the answered ask's Hermes session, and a task it becomes carries the
// earlier question and answer word for word (shown on the task, and in its brief / first run).

const Q1 = 'How are the supplier applications going for acme-widgets.example?';
const A1 = 'Four of five are live. One is stuck on a support ticket, which needs a reply by 30 Oct.';

async function answered(ask, adapter, text, output) {
  const id = ask.start(text);
  const n = adapter.runs.length;
  await until(() => adapter.runs.length === n + 1);
  adapter.status[adapter.runs[n].id] = { status: 'completed', output };
  await until(() => ask.get(id).status === 'done');
  return { id, run: adapter.runs[n] };
}

test('Ask reply: a quick follow-up is answered in the same conversation', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const ask = createAsk({ db, adapter, baseUrl: 'https://app.test', log: quiet, pollMs: 5 });

  const first = await answered(ask, adapter, Q1, A1);
  assert.doesNotMatch(first.run.instructions, /reply to your last answer/);
  assert.equal(ask.get(first.id).answer, A1);

  const reply = ask.start('Which PayPal account did Dealify ask about?', { replyTo: first.id });
  await until(() => adapter.runs.length === 2);
  const run = adapter.runs[1];
  assert.equal(run.sessionId, first.run.sessionId, 'the reply runs in the answered ask\'s session, so the assistant has the exchange');
  assert.match(run.instructions, /reply to your last answer in this conversation/);
  assert.equal(run.input, 'Which PayPal account did Dealify ask about?');
  assert.equal(adapter.sessions.length, 1, 'no new session for a reply');
  adapter.status[run.id] = { status: 'completed', output: 'The Acme one.' };
  await until(() => ask.get(reply).status === 'done');
  assert.equal(ask.get(reply).answer, 'The Acme one.');

  // A reply to the reply keeps going in the same conversation, with the whole thread behind it.
  const again = ask.start('Thanks', { replyTo: reply });
  await until(() => adapter.runs.length === 3);
  assert.equal(adapter.runs[2].sessionId, first.run.sessionId);
  assert.deepEqual(askThread(db, reply).map((m) => m.who), ['owner', 'assistant', 'owner', 'assistant']);
  adapter.status[adapter.runs[2].id] = { status: 'completed', output: 'No problem.' };
  await until(() => ask.get(again).status === 'done');
});

test('Ask reply: a follow-up that is real work becomes a task holding the earlier exchange', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const ask = createAsk({ db, adapter, baseUrl: 'https://app.test', log: quiet, pollMs: 5 });
  const first = await answered(ask, adapter, Q1, A1);

  const words = 'Draft the Twilio reply so I can approve it';
  const reply = ask.start(words, { replyTo: first.id });
  await until(() => adapter.runs.length === 2);
  // The intake files it as the real one does: task_create with the ask id its instructions give.
  assert.match(adapter.runs[1].instructions, new RegExp(`ask="${reply}"`));
  const { ref } = await tasks.create({ brand: 'SYS', tags: ['Admin'], title: 'Reply to Twilio support', brief: 'Draft the reply to the Twilio ticket for approval.', ask: reply });
  adapter.status[adapter.runs[1].id] = { status: 'completed', output: ref };
  await until(() => ask.get(reply).status === 'done');
  assert.equal(ask.get(reply).ref, ref);

  const task = getTask(db, ref);
  assert.equal(task.request, words, 'the reply is the request');
  assert.deepEqual(JSON.parse(task.request_thread), [{ who: 'owner', text: Q1 }, { who: 'assistant', text: A1 }]);
  // The brief, which the task's first run is given, carries the exchange word for word.
  assert.ok(task.brief.startsWith('Draft the reply to the Twilio ticket for approval.'));
  assert.ok(task.brief.includes(`Alex: ${Q1}`) || task.brief.includes(Q1));
  assert.ok(task.brief.includes(A1));
  assert.ok(task.brief.includes(words));
  const firstRun = adapter.runs.find((r) => r.sessionId === task.session_id);
  assert.ok(firstRun, 'the task started');
  assert.ok(String(firstRun.input).includes(A1), 'its first run is given the earlier answer');
  assert.ok(String(firstRun.input).includes(Q1), 'and the earlier question');

  // On the task page: the exchange it continued, then the reply.
  const html = threadHtml([], { request: task.request, requestThread: task.request_thread, requestTs: task.created_at });
  const iQ = html.indexOf('acme-widgets.example');
  const iA = html.indexOf('Four of five are live');
  const iR = html.indexOf('Draft the Twilio reply');
  assert.ok(iQ > -1 && iA > iQ && iR > iA, 'question, answer, then the reply, in that order');
  assert.match(html, /In the Ask box/);
  assert.match(html, /Your reply/);
  assert.match(html, /t-assistant/);
});

test('Ask reply: a task found from the reply (no ask id) still shows the exchange', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const ask = createAsk({ db, adapter, baseUrl: 'https://app.test', log: quiet, pollMs: 5 });
  const first = await answered(ask, adapter, Q1, A1);
  const reply = ask.start('Make that a task', { replyTo: first.id });
  await until(() => adapter.runs.length === 2);
  const { ref } = await tasks.create({ brand: 'SYS', tags: ['Admin'], title: 'Follow up', brief: 'b', start: false });
  adapter.status[adapter.runs[1].id] = { status: 'completed', output: ref };
  await until(() => ask.get(reply).status === 'done');
  assert.deepEqual(JSON.parse(getTask(db, ref).request_thread).map((m) => m.text), [Q1, A1]);
});

test('Ask reply: refused plainly when the answer is gone or the last reply is still going', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const ask = createAsk({ db, adapter, baseUrl: 'https://app.test', log: quiet, pollMs: 5 });
  assert.throws(() => ask.start('hello', { replyTo: 'no-such-ask' }), (e) => e.status === 404 && /can no longer be replied to/.test(e.message));
  const first = await answered(ask, adapter, Q1, A1);
  ask.start('one', { replyTo: first.id });
  assert.throws(() => ask.start('two', { replyTo: first.id }), (e) => e.status === 409);
  // A first ask (no reply) is unchanged: its own session, no reply wording.
  const plain = ask.start('Something else');
  await until(() => adapter.runs.length === 3);
  assert.notEqual(adapter.runs[2].sessionId, first.run.sessionId);
  assert.equal(db.prepare('SELECT parent_id FROM asks WHERE id = ?').get(plain).parent_id, null);
  // Let the asks still going end, so nothing is left polling.
  for (const r of adapter.runs) adapter.status[r.id] = { status: 'completed', output: 'ok' };
  await until(() => !db.prepare("SELECT 1 FROM asks WHERE status = 'running'").get());
});

test('Ask reply: the reply wording is only in a reply\'s instructions', () => {
  assert.doesNotMatch(intakeInstructions('https://x'), /reply to your last answer/);
  assert.match(intakeInstructions('https://x', { reply: true }), /reply to your last answer/);
});
