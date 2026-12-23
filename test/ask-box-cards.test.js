// Words typed in the Ask box about a task that is waiting on the owner are his message to it, never
// the answer to its card: a question set, a single question, an approval and a review all stay
// exactly as they were while the agent answers him. Only an answer the intake can tie to the question
// on screen is taken as one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { intakeInstructions } from '../src/ask.js';
import { runInstructions } from '../src/tasks.js';
import { fromAskBox, sameQuestion } from '../src/chatcards.js';
import { names } from '../src/names.js';
import { quiet, setup, until } from './helpers.js';

async function serve(t, opts) {
  const ctx = setup(opts);
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const send = async (args) => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer secret' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'task_message', arguments: args } }),
    });
    const body = await res.text();
    const msg = JSON.parse(body.startsWith('{') ? body : body.split('\n').find((l) => l.startsWith('data:')).slice(5));
    return { isError: !!msg.result.isError, data: msg.result.content[0].text };
  };
  const make = async (title) => (await ctx.tasks.create({ brand: 'SC', title, brief: 'b', start: false })).ref;
  return { ...ctx, base, send, make };
}

const card = (db, ref) => {
  const t = getTask(db, ref);
  return { status: t.status, needs: t.needs, options: t.options, context: t.context, action: t.action, result: t.result, purpose: t.purpose };
};
const answers = (db) => db.prepare('SELECT answer FROM questions ORDER BY n').all().map((q) => q.answer);
const open = (db) => db.prepare('SELECT COUNT(*) AS n FROM decisions WHERE answered_at IS NULL').get().n;
const SET = [
  { question: 'How long do unused hours last?', context: 'The figures', options: ['12 months', '6 months'] },
  { question: 'Send the agreement?', options: ['Send it', 'Change it'] },
];

test('a question from the Ask box reaches the task at once and leaves every question of a set open', async (t) => {
  const c = await serve(t);
  const ref = await c.make('Agreement for a client');
  c.tasks.update(ref, { status: 'needs_you', needs: '2 decisions', questions: SET });
  const before = card(c.db, ref);
  const r = await c.send({ ref, text: 'How is the client getting on?', via: 'Ask box', ask: 'a1' });
  assert.equal(r.isError, false, r.data);
  assert.match(r.data, /card is still open, unanswered/);
  assert.deepEqual(card(c.db, ref), before);
  assert.deepEqual(answers(c.db), [null, null]);
  await until(() => c.adapter.runs.length === 1);
  const run = c.adapter.runs[0];
  assert.equal(run.input, '[Relayed from Ask box (the card stays open)] How is the client getting on?');
  assert.match(run.instructions, /\[Relayed from Ask box \(the card stays open\)\].*never the answer to that card or an approval/);
  // The turn reports in summary only, and ends: still the same card.
  c.tasks.update(ref, { summary: 'Answered how the client is getting on.' });
  c.adapter.status[run.id] = { status: 'completed', output: 'Well.' };
  await until(() => !getTask(c.db, ref).running && c.db.prepare("SELECT status FROM task_runs").get().status === 'completed');
  assert.deepEqual(card(c.db, ref), before);
  assert.deepEqual(answers(c.db), [null, null]);
  assert.equal(c.adapter.runs.length, 1, 'no second turn');
});

test('a single question, an approval and a review stay as they were too', async (t) => {
  const c = await serve(t);
  const cards = [
    { status: 'needs_you', needs: 'Which day?', context: 'Both are free', options: ['Monday', 'Friday'] },
    { status: 'needs_you', needs: 'Send the email?', context: 'To: a customer', action: 'Send the email' },
    { status: 'review', summary: 'Built', next_step: 'nothing', result: 'It is live', purpose: 'A page' },
  ];
  for (const [i, args] of cards.entries()) {
    const ref = await c.make(`Card ${i}`);
    c.tasks.update(ref, args);
    const before = card(c.db, ref);
    const asked = open(c.db);
    const r = await c.send({ ref, text: i === 1 ? 'yes, send it' : 'How is this one going?', via: 'Ask box', ask: `b${i}`, ...(i === 1 ? { answers: 'Send the email?' } : {}) });
    assert.equal(r.isError, false, r.data);
    await until(() => c.adapter.runs.length === i + 1);
    assert.deepEqual(card(c.db, ref), before);
    assert.equal(open(c.db), asked, 'the question is still unanswered on record');
    assert.match(c.adapter.runs[i].input, /^\[Relayed from Ask box \(the card stays open\)\] /);
  }
});

test('an answer tied to the question on screen is taken; one tied to another question is refused with the right one', async (t) => {
  const c = await serve(t);
  const ref = await c.make('Agreement for a client');
  c.tasks.update(ref, { status: 'needs_you', needs: '2 decisions', questions: SET });
  const wrong = await c.send({ ref, text: 'yes send it', via: 'Ask box', answers: 'Send the agreement?' });
  assert.equal(wrong.isError, true);
  assert.match(wrong.data, /question on screen .* is "How long do unused hours last\?".*Nothing was changed/);
  assert.deepEqual(answers(c.db), [null, null]);
  const right = await c.send({ ref, text: 'Make the unused hours last 12 months', via: 'Ask box', answers: 'how long do unused hours last' });
  assert.equal(right.isError, false, right.data);
  assert.deepEqual(answers(c.db), ['Make the unused hours last 12 months', null]);
  assert.equal(getTask(c.db, ref).needs, 'Send the agreement?');
});

test('words sent beside a card that never reached the model go again with the card still up', async (t) => {
  const c = await serve(t);
  const ref = await c.make('Which day');
  c.tasks.update(ref, { status: 'needs_you', needs: 'Which day?', options: ['Monday', 'Friday'] });
  const before = card(c.db, ref);
  await c.send({ ref, text: 'How is this going?', via: 'Ask box' });
  await until(() => c.adapter.runs.length === 1);
  c.adapter.status[c.adapter.runs[0].id] = { status: 'failed', error: 'HTTP 429: rate_limit_error: This request would exceed your account\'s rate limit.' };
  await until(() => c.db.prepare('SELECT COUNT(*) AS n FROM queued WHERE note = 1').get().n === 1 || c.adapter.runs.length === 2);
  assert.deepEqual(card(c.db, ref), before);
});

test('a hold check is not lifted by a question; the intake is told to file it', async (t) => {
  const c = await serve(t);
  const ref = await c.make('Held work');
  c.db.prepare("UPDATE tasks SET status = 'needs_you', needs = 'Carry on, keep holding, or drop it?', paused_at = ?, hold_asked_at = ? WHERE ref = ?").run(Date.now() - 1000, Date.now(), ref);
  const r = await c.send({ ref, text: 'How far did this get?', via: 'Ask box' });
  assert.equal(r.isError, true);
  assert.match(r.data, /on hold.*file them as a new task/);
  assert.ok(getTask(c.db, ref).paused_at, 'still on hold');
});

test('a task that is not waiting on the owner carries on and reopens as before', async (t) => {
  const c = await serve(t);
  const ref = await c.make('Finished work');
  c.db.prepare("UPDATE tasks SET status = 'done' WHERE ref = ?").run(ref);
  assert.equal((await c.send({ ref, text: 'One more thing', via: 'Ask box' })).isError, false);
  await until(() => c.adapter.runs.length === 1);
  assert.equal(c.adapter.runs[0].input, '[Relayed from Ask box] One more thing');
  assert.equal(getTask(c.db, ref).status, 'working');
});

test('the intake and the run rules say so', () => {
  const p = intakeInstructions('https://app.test', { askId: 'x' });
  assert.match(p, /its card stays open, unanswered/);
  assert.match(p, /answers = that question word for word; never for an approval/);
  assert.match(runInstructions({ ref: 'SC-1', title: 'T', tags: [], status: 'needs_you' }, 'https://app.test'), /Answer what they said in this turn's reply/);
  for (const via of ['Ask box', 'the Ask box', 'TechTeamUp Ask box', `TechTeamUp Ask ${names.assistant}`]) assert.equal(fromAskBox({ via }), true);
  assert.equal(fromAskBox({ via: 'Telegram' }), false);
  assert.equal(sameQuestion('', ''), false);
});
