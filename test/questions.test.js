import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask } from '../src/db.js';
import { needsCard, taskTop } from '../src/views.js';
import { alertText } from '../src/telegram.js';
import { setup, until, WAIT } from './helpers.js';

const QS = [
  { question: 'Which supplier range goes live first?', context: 'Range A: 120 products, margin 38%.\nRange B: 60 products, margin 44%.', options: ['Range A', 'Range B'], recommended: 'Range B' },
  { question: 'Price the kits ex VAT or inc VAT?', options: ['Ex VAT', 'Inc VAT', 'Both'], recommended: '1' },
  { question: 'Anything to add for the launch email?' },
];

async function asked(opts = {}) {
  const env = setup();
  await env.tasks.create({ brand: 'SC', tags: ['SEO'], title: 'Launch the range', brief: 'b', start: false });
  const r = env.tasks.update('SC-1', { status: 'needs_you', needs: 'Three decisions on the new range', questions: QS, summary: 'Ready to launch', ...opts });
  return { ...env, r };
}

const completeRuns = (adapter) => adapter.runs.forEach((r) => (adapter.status[r.id] = { status: 'completed' }));
const decisions = (db) => db.prepare('SELECT needs, outcome, answer FROM decisions ORDER BY id').all();

test('questions: the first one goes on screen as the Needs you question; one alert names the set', async (t) => {
  const { db, tasks, sent, r } = await asked();
  t.after(() => tasks.stop());
  assert.equal(r.status, 'needs_you');
  assert.equal(r.needs, QS[0].question);
  assert.deepEqual(r.options, ['Range A', 'Range B']);
  assert.equal(r.context, QS[0].context);
  assert.equal(r.questions.status, 'open');
  assert.equal(r.questions.position, 1);
  assert.equal(r.questions.total, 3);
  assert.equal(r.questions.items[1].recommended, 'Ex VAT'); // given by number
  assert.equal(r.questions.items[2].recommended, null);
  assert.deepEqual(sent, ['Launch the range needs you: Three decisions on the new range (3 questions)\nhttps://app.test/t/SC-1']);
  const task = getTask(db, 'SC-1');
  assert.equal(task.q_pos, 1);
  assert.equal(task.q_total, 3);
  assert.equal(task.q_rec, 'Range B');
  assert.equal(alertText(task, 'https://app.test'), sent[0]);
});

test('questions: bad input is refused with a plain reason', async (t) => {
  const { tasks } = await asked();
  t.after(() => tasks.stop());
  const ask = (questions, extra = {}) => () => tasks.update('SC-1', { status: 'needs_you', needs: 'x', questions, ...extra });
  assert.throws(ask([]), /at least one question/);
  assert.throws(ask([{ question: 'a', options: ['only one'] }]), /2 to 4 answers/);
  assert.throws(ask([{ question: 'a', options: ['x', 'y'], recommended: 'z' }]), /recommended must be one of its options/);
  assert.throws(ask([{ question: 'a\n\nb'.repeat(200) }]), /question 1 is 600 characters; the limit is 300: cut at least 300/);
  assert.throws(ask([{ question: 'a' }], { options: ['x', 'y'] }), /leave out top-level options/);
  assert.throws(ask([{ question: 'a' }], { status: 'waiting', ...WAIT() }), /go with status needs_you/);
});

test('questions: each answer shows the next at once, with no run and no alert; the last sends every answer to the session', async (t) => {
  const { db, adapter, tasks, sent } = await asked();
  t.after(() => tasks.stop());
  const a1 = await tasks.message('SC-1', 'Range B');
  assert.deepEqual(a1, { ref: 'SC-1', queued: false, answered: true });
  let task = getTask(db, 'SC-1');
  assert.equal(task.status, 'needs_you');
  assert.equal(task.needs, QS[1].question);
  assert.equal(task.q_pos, 2);
  assert.equal(adapter.runs.length, 0);
  assert.equal(sent.length, 1);
  // Typed instead of tapped, relayed from Telegram.
  await tasks.message('SC-1', 'Ex VAT, but show both on the product page', { via: 'Telegram' });
  assert.equal(getTask(db, 'SC-1').q_pos, 3);
  assert.equal(adapter.runs.length, 0);
  await tasks.message('SC-1', 'Mention free artwork');
  await until(() => adapter.runs.length === 1);
  task = getTask(db, 'SC-1');
  assert.equal(task.status, 'working');
  assert.equal(task.needs, '');
  assert.equal(task.q_total, 0);
  assert.equal(adapter.runs[0].input, [
    'Answers to: Three decisions on the new range',
    '',
    '1. Which supplier range goes live first?\nAnswer: Range B (your recommendation)',
    '',
    '2. Price the kits ex VAT or inc VAT?\nAnswer: Ex VAT, but show both on the product page',
    '',
    '3. Anything to add for the launch email?\nAnswer: Mention free artwork',
    '',
    'All 3 answered.',
  ].join('\n'));
  const q = tasks.publicTask(task).questions;
  assert.equal(q.status, 'finished');
  assert.equal(q.answered, 3);
  assert.equal(q.items[1].via, 'Telegram');
  assert.equal(q.items[0].answer, 'Range B');
  // Feedback: one row per question, each answered.
  assert.deepEqual(decisions(db).map((d) => [d.needs, d.outcome]), [[QS[0].question, 'accepted'], [QS[1].question, 'replied'], [QS[2].question, 'answered']]);
  // The next message is an ordinary message again (queued behind the answers run).
  const more = await tasks.message('SC-1', 'One more thing');
  assert.equal(more.queued, true);
  assert.equal(more.answered, undefined);
  completeRuns(adapter);
});

test('questions: back shows the earlier question with its answer; skip moves on; skipped ones are reported', async (t) => {
  const { db, adapter, tasks } = await asked();
  t.after(() => tasks.stop());
  await assert.rejects(tasks.questionMove('SC-1', 'back'), /first question/);
  await tasks.message('SC-1', 'Range A');
  assert.deepEqual(await tasks.questionMove('SC-1', 'back'), { ref: 'SC-1', position: 1 });
  let task = getTask(db, 'SC-1');
  assert.equal(task.needs, QS[0].question);
  assert.equal(task.q_answer, 'Range A');
  const html = taskTop(task, { running: false, options: ['Range A', 'Range B'] });
  assert.match(html, /class="btn secondary chosen" name="text" value="Range A" aria-pressed="true"/);
  // Changing the answer goes on to the first question still open.
  await tasks.message('SC-1', 'Range B');
  assert.equal(getTask(db, 'SC-1').q_pos, 2);
  assert.deepEqual(await tasks.questionMove('SC-1', 'skip'), { ref: 'SC-1', position: 3 });
  assert.equal(adapter.runs.length, 0);
  const done = await tasks.questionMove('SC-1', 'skip');
  assert.equal(done.finished, true);
  await until(() => adapter.runs.length === 1);
  assert.match(adapter.runs[0].input, /2\. Price the kits ex VAT or inc VAT\?\nAnswer: Skipped/);
  assert.match(adapter.runs[0].input, /1 of 3 answered, 2 skipped\.$/);
  task = getTask(db, 'SC-1');
  assert.equal(task.status, 'working');
  const q = tasks.publicTask(task).questions;
  assert.deepEqual(q.items.map((i) => [i.answer, i.skipped]), [['Range B', false], [null, true], [null, true]]);
  await assert.rejects(tasks.questionMove('SC-1', 'skip'), /No questions are open/);
});

test('questions: going back to an answered one and skipping it keeps the answer', async (t) => {
  const { db, tasks } = await asked();
  t.after(() => tasks.stop());
  await tasks.message('SC-1', 'Range A');
  await tasks.questionMove('SC-1', 'back');
  await tasks.questionMove('SC-1', 'skip');
  const task = getTask(db, 'SC-1');
  assert.equal(task.q_pos, 2);
  assert.equal(tasks.publicTask(task).questions.items[0].answer, 'Range A');
});

// A turn per answer let the chat act on half a set, replace it and ask the rest again in
// the conversation. Every set now reaches the session once, when the last is answered or skipped,
// including a set an older session asked with wake_on "each" and one already open in that mode.
test('questions: nothing reaches the session until the last answer, even when an older session asks for each answer', async (t) => {
  const { db, adapter, tasks } = await asked({ wake_on: 'each' });
  t.after(() => tasks.stop());
  await tasks.message('SC-1', 'Range B', { q: '1' });
  await tasks.message('SC-1', 'Inc VAT, I expect we will show both', { q: '2' });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(adapter.runs.length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM queued').get().n, 0);
  let task = getTask(db, 'SC-1');
  assert.equal(task.status, 'needs_you');
  assert.equal(task.q_pos, 3);
  // A set left open in the old mode (from before the change) behaves the same.
  db.prepare("UPDATE question_sets SET wake_on = 'each'").run();
  await tasks.message('SC-1', 'Nothing to add', { q: '3' });
  await until(() => adapter.runs.length === 1);
  assert.match(adapter.runs[0].input, /^Answers to: Three decisions on the new range\n\n1\. .*\nAnswer: Range B \(your recommendation\)\n\n2\. .*\nAnswer: Inc VAT, I expect we will show both\n\n3\. .*\nAnswer: Nothing to add\n\nAll 3 answered\.$/);
  task = getTask(db, 'SC-1');
  assert.equal(task.status, 'working');
  assert.equal(tasks.publicTask(task).questions.wake_on, undefined);
  completeRuns(adapter);
});

test('questions: a summary-only update with the retired wake_on is accepted and keeps the set', async (t) => {
  const { db, tasks } = await asked();
  t.after(() => tasks.stop());
  tasks.update('SC-1', { summary: 'Still waiting on the answers', wake_on: 'each' });
  assert.equal(getTask(db, 'SC-1').q_total, 3);
});

test('questions: an answer that asks to hold off answers the question and does not cut the going turn short', async (t) => {
  const { adapter, tasks } = await asked();
  t.after(() => tasks.stop());
  const stops = [];
  adapter.stopRun = async (id) => stops.push(id);
  await tasks.message('SC-1', 'Range B');
  await tasks.message('SC-1', 'Ex VAT');
  await tasks.message('SC-1', 'Nothing yet');
  await until(() => adapter.runs.length === 1);
  // The answers turn is going; a fresh set is asked from it and answered with "hold off".
  tasks.update('SC-1', { status: 'needs_you', needs: 'One more', questions: [{ question: 'Send the launch email now?', options: ['Now', 'Later'] }] });
  const r = await tasks.message('SC-1', 'Hold off until Kate replies', { q: '1' });
  await new Promise((r2) => setTimeout(r2, 30));
  assert.deepEqual(stops, []);
  assert.equal(r.answered, true);
  // The same words as an ordinary message do cut it short.
  await tasks.message('SC-1', 'Hold off until Kate replies');
  await until(() => stops.length === 1);
  completeRuns(adapter);
});

test('questions: the task page answers in the question panel; cards keep Reply', async (t) => {
  const { db, tasks } = await asked();
  t.after(() => tasks.stop());
  const task = getTask(db, 'SC-1');
  const html = taskTop(task, { running: false, options: ['Range A', 'Range B'] });
  const box = html.match(/<form class="qreply"[^]*?<\/form>/)?.[0];
  assert.ok(box, 'the panel has its own answer box');
  assert.match(box, /action="\/t\/SC-1\/message"/);
  assert.match(box, /<input type="hidden" name="q" value="1">/);
  assert.match(box, /Or type your own answer/);
  assert.match(box, /aria-label="Type your answer to question 1 of 3"/);
  // Under the suggested answers, above Back/Skip and snooze (owner feedback).
  assert.ok(html.indexOf('class="qreply"') > html.indexOf('class="answer q"'));
  assert.ok(html.indexOf('class="qreply"') < html.indexOf('class="qnav"'));
  assert.ok(html.indexOf('class="qreply"') < html.indexOf('class="snooze"'));
  // No Reply pointing at the conversation's message box on the task page.
  assert.doesNotMatch(html.match(/<form class="answer[^]*?<\/form>/)[0], /data-reply/);
  // A question with nothing to tap: the box is the answer.
  await tasks.message('SC-1', 'Range B');
  await tasks.message('SC-1', 'Ex VAT');
  const t3 = taskTop(getTask(db, 'SC-1'), { running: false, options: [] });
  assert.match(t3, /<label class="qreply-l"[^>]*>Type your answer<\/label>/);
  assert.match(t3, /name="q" value="3"/);
  // The inbox card still offers Reply, which opens the task at the panel's box.
  assert.match(needsCard(getTask(db, 'SC-1'), []), /href="\/t\/SC-1#reply"[^>]*data-reply>Type your answer/);
  // Once the set is done the box goes with it.
  await tasks.message('SC-1', 'Nothing');
  assert.doesNotMatch(taskTop(getTask(db, 'SC-1'), { running: true, options: [] }), /qreply/);
});

test('questions: an answer says which question it is for; one for a question no longer on screen never lands on another', async (t) => {
  const { db, adapter, tasks } = await asked();
  t.after(() => tasks.stop());
  // Tapped on question 1 (the page sends q=1): answered as normal.
  await tasks.message('SC-1', 'Range B', { q: '1' });
  assert.equal(getTask(db, 'SC-1').q_pos, 2);
  // The same tap again from a screen still showing question 1: a repeat, nothing changes.
  const again = await tasks.message('SC-1', 'Range B', { q: '1' });
  assert.equal(again.repeat, true);
  assert.equal(getTask(db, 'SC-1').q_pos, 2);
  assert.equal(db.prepare('SELECT answer FROM questions WHERE n = 2').get().answer, null);
  // A different answer for question 1 (another screen behind): refused, question 2 untouched.
  await assert.rejects(tasks.message('SC-1', 'Range A', { q: 1 }), (e) => e.status === 409 && /Question 1 was already answered \("Range B"\); question 2 of 3 is showing now/.test(e.message));
  assert.equal(db.prepare('SELECT answer FROM questions WHERE n = 2').get().answer, null);
  assert.equal(db.prepare('SELECT answer FROM questions WHERE n = 1').get().answer, 'Range B');
  // The right question number still answers it.
  await tasks.message('SC-1', 'Inc VAT', { q: 2 });
  await tasks.message('SC-1', 'No', { q: 3 });
  await until(() => adapter.runs.length === 1);
  // After the set is finished, a late tap for one of its questions is refused, not sent as a message.
  await assert.rejects(tasks.message('SC-1', 'Ex VAT', { q: 2 }), (e) => e.status === 409 && /those questions are finished/.test(e.message));
  const late = await tasks.message('SC-1', 'No', { q: 3 });
  assert.equal(late.repeat, true);
  assert.equal(adapter.runs.length, 1);
  completeRuns(adapter);
});

test('questions: a summary-only update keeps them; a new question or another status drops the rest', async (t) => {
  const { db, tasks } = await asked();
  t.after(() => tasks.stop());
  tasks.update('SC-1', { summary: 'Still ready' });
  let task = getTask(db, 'SC-1');
  assert.equal(task.q_pos, 1);
  assert.deepEqual(JSON.parse(task.options), ['Range A', 'Range B']);
  const r = tasks.update('SC-1', { status: 'needs_you', needs: 'Approve the launch', action: 'Launch it' });
  assert.equal(r.questions.status, 'cancelled');
  task = getTask(db, 'SC-1');
  assert.equal(task.q_total, 0);
  assert.equal(task.action, 'Launch it');
  // A new set replaces the open one.
  tasks.update('SC-1', { status: 'needs_you', needs: 'Again', questions: QS.slice(0, 2) });
  tasks.update('SC-1', { status: 'needs_you', needs: 'Other', questions: QS.slice(1) });
  assert.deepEqual(db.prepare('SELECT status FROM question_sets ORDER BY id').all().map((s) => s.status), ['cancelled', 'cancelled', 'open']);
  // Waiting is refused while questions are open: they need the owner.
  assert.throws(() => tasks.update('SC-1', { status: 'waiting', ...WAIT(), summary: 'On hold' }), /has questions open on it/);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM question_sets WHERE status = 'open'").get().n, 1);
  tasks.update('SC-1', { status: 'working', summary: 'Back on it' });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM question_sets WHERE status = 'open'").get().n, 0);
});

test('questions on the page: progress, the recommended answer marked, back and skip, and the card says which question', async (t) => {
  const { db, tasks } = await asked();
  t.after(() => tasks.stop());
  await tasks.message('SC-1', 'Range A');
  const task = getTask(db, 'SC-1');
  const options = ['Ex VAT', 'Inc VAT', 'Both'];
  const html = taskTop(task, { running: false, options });
  const card = needsCard(task, options);
  assert.match(html, /<p class="qprog"><b>Question 2 of 3<\/b> · Three decisions on the new range<\/p>/);
  assert.match(html, /<button class="btn primary" name="text" value="Ex VAT">Ex VAT<span class="rec">Recommended<\/span><\/button>/);
  assert.match(html, /<button class="btn secondary" name="text" value="Inc VAT">Inc VAT<\/button>/);
  assert.match(html, /<form class="answer q" method="post" action="\/t\/SC-1\/message" data-ref="SC-1"><input type="hidden" name="q" value="2">/);
  assert.match(html, /<form class="qreply"/); // its own answer box, no Reply to the chat box
  assert.match(card, /<a class="btn secondary" href="\/t\/SC-1#reply"[^>]*>Reply<\/a>/);
  assert.match(html, /<form class="qnav" method="post" action="\/t\/SC-1\/question"[^>]*><button class="btn link" name="move" value="back">/);
  assert.match(html, /<progress class="qbar" max="3" value="2"/);
  assert.match(html, /value="skip"/);
  assert.doesNotMatch(html, /decide-sum/);
  assert.match(card, /2 of 3: Price the kits ex VAT or inc VAT\?/);
  assert.match(card, /class="answer q"/);
  // The free-text question: no buttons, the box is the answer.
  await tasks.message('SC-1', 'Ex VAT');
  const last = taskTop(getTask(db, 'SC-1'), { running: false, options: [] });
  assert.match(last, /<label class="qreply-l"[^>]*>Type your answer<\/label>/);
  assert.match(last, /value="back">/);
  assert.doesNotMatch(last, /value="back" disabled/);
});

test('a single Needs you question with options works as before', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', tags: ['SEO'], title: 'One question', brief: 'b', start: false });
  tasks.update('SC-1', { status: 'needs_you', needs: 'Approve?', options: ['Approve', 'Decline'] });
  const html = taskTop(getTask(db, 'SC-1'), { running: false, options: ['Approve', 'Decline'] });
  assert.match(html, /<form class="answer" method="post"/);
  assert.doesNotMatch(html, /qnav|qprog|Recommended/);
  await tasks.message('SC-1', 'Approve');
  await until(() => adapter.runs.length === 1);
  assert.equal(adapter.runs[0].input, 'Approve');
  assert.equal(getTask(db, 'SC-1').status, 'working');
  assert.equal(tasks.publicTask(getTask(db, 'SC-1')).questions, undefined);
  completeRuns(adapter);
});
