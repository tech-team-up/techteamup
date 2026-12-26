import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { cardKey } from '../src/cards.js';
import { ensureProject, projectSet } from '../src/projects.js';
import { createLater } from '../src/later.js';
import { addPerson, setOwner } from '../src/auth.js';
import { quiet, setup, tick, until } from './helpers.js';

// What a person presses or writes counts only for what was on their screen. Every case here opens a page,
// changes the task from the other side, then presses or sends on the old page: an approval of a result
// nobody had read, a yes to an email that had been rewritten behind the same button, an answer to one set
// of questions filed under the next, a question skipped unseen, words written before a question taken as
// its answer.

async function open(t) {
  const ctx = setup();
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
  const post = async (path, body) => {
    const r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, ...(await r.json()) };
  };
  const make = async (title = 'Proof for Taylor') => (await ctx.tasks.create({ brand: 'SC', title, brief: 'b', start: false })).ref;
  // A form as the page has it: its hidden fields, by name.
  const form = async (ref, cls) => {
    const html = await (await fetch(`${base}/t/${ref}`)).text();
    const f = html.match(new RegExp(`<form class="${cls}[" ][\\s\\S]*?</form>`))?.[0] || '';
    return Object.fromEntries([...f.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
  };
  const said = () => ctx.adapter.runs.map((r) => String(r.input)).join('\n') + (ctx.db.prepare('SELECT group_concat(text, char(10)) AS t FROM queued').get().t || '');
  const answers = () => ctx.db.prepare('SELECT s.title, q.n, q.answer, q.skipped FROM questions q JOIN question_sets s ON s.id = q.set_id WHERE q.answer IS NOT NULL OR q.skipped = 1 ORDER BY q.id').all();
  return { ...ctx, base, post, make, form, said, answers };
}
const review = (o = {}) => ({ status: 'review', summary: 's', result: 'The quote is £100', purpose: 'p', ...o });
const TWO = (a, b) => [{ question: a, options: ['Yes', 'No'] }, { question: b, options: ['Yes', 'No'] }];

test('Approve on a page whose result has been replaced approves nothing; on the page as it is now, it does', async (t) => {
  const x = await open(t);
  const ref = await x.make();
  x.tasks.update(ref, review());
  const old = await x.form(ref, 'answer approve');
  assert.ok(old.card, 'the page says which card it shows');
  x.tasks.update(ref, review({ result: 'The quote is £900' }));
  const r = await x.post(`/t/${ref}/approve`, old);
  assert.equal(r.status, 409);
  assert.match(r.error, /changed after this page showed it, so nothing was approved/);
  assert.equal(getTask(x.db, ref).status, 'review');
  assert.equal((await x.post(`/t/${ref}/approve`, await x.form(ref, 'answer approve'))).status, 'done');
  // Pressed again because the answer never came back: still done, no error.
  assert.equal((await x.post(`/t/${ref}/approve`, old)).status, 'done');
});

test('a new summary under the same result is still the same card', async (t) => {
  const x = await open(t);
  const ref = await x.make();
  x.tasks.update(ref, review());
  const old = await x.form(ref, 'answer approve');
  x.tasks.update(ref, { summary: 'Sent the proof as well' });
  assert.equal((await x.post(`/t/${ref}/approve`, old)).status, 'done');
});

test('a yes to an email does not send the one that replaced it behind the same button', async (t) => {
  const x = await open(t);
  const ref = await x.make();
  const card = (context) => x.tasks.update(ref, { status: 'needs_you', needs: 'OK the email to Taylor', context, action: 'Send the email' });
  card('Hi Taylor, 10% off.');
  const old = await x.form(ref, 'answer decide');
  card('Hi Taylor, 50% off.');
  const tap = { text: 'Go ahead: Send the email', ...old };
  const r = await x.post(`/t/${ref}/message`, tap);
  assert.equal(r.status, 409);
  assert.match(r.error, /nothing was sent/);
  await tick(60);
  assert.doesNotMatch(x.said(), /Go ahead/);
  assert.equal(getTask(x.db, ref).status, 'needs_you');
  const now = { ...tap, ...(await x.form(ref, 'answer decide')), receipt: 'tap-000001' };
  assert.equal((await x.post(`/t/${ref}/message`, now)).ref, ref);
  // The same tap once more, as after a lost reply: taken as the one already in.
  assert.equal((await x.post(`/t/${ref}/message`, now)).repeat, true);
  await until(() => /Go ahead: Send the email/.test(x.said()));
});

test('an answer to questions that were replaced never lands on the new ones with the same number', async (t) => {
  const x = await open(t);
  const ref = await x.make();
  x.tasks.update(ref, { status: 'needs_you', needs: 'First set', questions: TWO('Print it in blue?', 'And the back?') });
  const old = await x.form(ref, 'answer q');
  x.tasks.update(ref, { status: 'needs_you', needs: 'Second set', questions: TWO('Delete the old photos?', 'Tell Sam?') });
  const tap = await x.post(`/t/${ref}/message`, { ...old, text: 'Yes' });
  assert.equal(tap.status, 409);
  assert.deepEqual(x.answers(), []);
  assert.equal(getTask(x.db, ref).needs, 'Delete the old photos?');
  // Typed words are kept with the question they were for, and reach the assistant as that.
  const typed = await x.post(`/t/${ref}/message`, { ...old, tap: undefined, text: 'Navy, not blue', receipt: 'typed-00001' });
  assert.equal(typed.answered, true);
  await x.post(`/t/${ref}/message`, { ...old, tap: undefined, text: 'Navy, not blue', receipt: 'typed-00001' });
  assert.deepEqual(x.answers(), [{ title: 'First set', n: 1, answer: 'Navy, not blue', skipped: 0 }]);
  await until(() => /question 1 of "First set" \(Print it in blue\?\)/.test(x.said()));
  assert.equal(getTask(x.db, ref).needs, 'Delete the old photos?', 'the new question is still up');
  assert.equal(getTask(x.db, ref).status, 'needs_you');
});

test('Skip pressed twice, or again on another screen, skips one question', async (t) => {
  const x = await open(t);
  const ref = await x.make();
  x.tasks.update(ref, { status: 'needs_you', needs: 'Set', questions: [...TWO('One?', 'Two?'), { question: 'Three?' }] });
  const nav = await x.form(ref, 'qnav');
  const both = await Promise.all([1, 2].map(() => x.post(`/t/${ref}/question`, { move: 'skip', ...nav })));
  assert.deepEqual(both.map((r) => r.position), [2, 2]);
  assert.deepEqual(x.answers().map((q) => q.n), [1]);
  assert.equal(getTask(x.db, ref).needs, 'Two?');
  assert.equal((await x.post(`/t/${ref}/question`, { move: 'back', ...nav })).position, 2, 'Back from a page left on question 1 moves nothing');
});

for (const [what, card] of [
  ['a question', { status: 'needs_you', needs: 'Which colour?', questions: TWO('Red?', 'Blue?') }],
  ['an approval', { status: 'needs_you', needs: 'OK to pay?', context: 'c', action: 'Pay the invoice' }],
  ['work to review', review()],
]) {
  test(`words written before ${what} came up are not taken as its answer`, async (t) => {
    const x = await open(t);
    const later = createLater({ db: x.db, tasks: x.tasks, log: quiet });
    const ref = await x.make();
    const before = await x.form(ref, 'none');
    assert.deepEqual(before, {});
    const held = later.add({ kind: 'message', ref, text: 'Copy in Sam', at: Date.now() + 60_000 });
    x.tasks.update(ref, card);
    const up = getTask(x.db, ref);
    // Scheduled earlier.
    await later.sendNow(held.id);
    // Sent from a page that had no card up yet.
    await x.post(`/t/${ref}/message`, { text: 'And use the new logo', card: '' });
    await until(() => /Copy in Sam/.test(x.said()) && /new logo/.test(x.said()));
    const now = getTask(x.db, ref);
    assert.equal(now.status, up.status);
    assert.equal(cardKey(now), cardKey(up), 'the card is as it was');
    assert.deepEqual(x.answers(), []);
    assert.equal(x.db.prepare('SELECT COUNT(*) AS n FROM decisions WHERE outcome IS NOT NULL').get().n, 0);
  });
}

test('words scheduled while a card was up still answer that card', async (t) => {
  const x = await open(t);
  const later = createLater({ db: x.db, tasks: x.tasks, log: quiet });
  const ref = await x.make();
  x.tasks.update(ref, { status: 'needs_you', needs: 'Which paper?', options: ['Silk', 'Matt'] });
  const held = later.add({ kind: 'message', ref, text: 'Matt', at: Date.now() + 60_000 });
  await later.sendNow(held.id);
  await tick(40);
  assert.equal(getTask(x.db, ref).status, 'working');
  assert.equal(x.db.prepare('SELECT outcome FROM decisions').get().outcome, 'accepted');
});

test('a message waiting for the turn to end does not take down the card that turn put up', async (t) => {
  const x = await open(t);
  const ref = await x.make();
  await x.tasks.message(ref, 'Start on it');
  await until(() => x.adapter.runs.length === 1);
  await x.tasks.message(ref, 'Use the large size');
  await tick(5);
  x.tasks.update(ref, { status: 'needs_you', needs: 'OK to pay?', context: 'c', action: 'Pay the invoice' });
  x.adapter.status.run_1 = { status: 'completed' };
  await until(() => x.adapter.runs.some((r) => /large size/.test(String(r.input))));
  const now = getTask(x.db, ref);
  assert.equal(now.status, 'needs_you');
  assert.equal(now.action, 'Pay the invoice');
});

test('the same words sent again after a lost reply arrive once, from a watcher too', async (t) => {
  const x = await open(t);
  await setOwner(x.db, 'owner@example.test', 'correct horse battery staple');
  const priya = await addPerson(x.db, { email: 'priya@example.test', name: 'Priya', role: 'member', password: 'correct horse battery staple' });
  const ref = await x.make();
  x.tasks.update(ref, { status: 'needs_you', needs: 'OK to pay?', context: 'c', action: 'Pay the invoice' });
  for (let i = 0; i < 2; i++) await x.tasks.message(ref, 'I think Tuesday', { user: { id: priya, role: 'member' }, bystander: true, receipt: 'web-again-01' });
  await tick(40);
  assert.equal(x.said().split('I think Tuesday').length - 1, 1);
});

test('a project is approved only as it stands on the screen, and only while it is up for review', async (t) => {
  const x = await open(t);
  const p = ensureProject(x.db, 'Spring launch', x.db.prepare("SELECT id FROM brands WHERE key = 'SC'").get().id);
  const send = (result) => projectSet(x.db, { name: p.slug, status: 'review', result });
  const card = async () => (await (await fetch(`${x.base}/projects/${p.slug}`)).text()).match(/name="card" value="([^"]+)"/)[1];
  const press = (what, body = {}) => fetch(`${x.base}/projects/${p.slug}/${what}`, { method: 'POST', redirect: 'manual', body: new URLSearchParams(body) });
  const status = () => x.db.prepare('SELECT status FROM projects WHERE id = ?').get(p.id).status;
  send('The shop is live.');
  const old = await card();
  send('The shop is live, without the gift cards.');
  await press('approve', { card: old });
  assert.equal(status(), 'review');
  const now = await card();
  await press('reopen');
  await press('approve', { card: now }); // another screen, still open on the review
  assert.equal(status(), 'open');
  send('The shop is live, gift cards too.');
  await press('approve', { card: await card() });
  assert.equal(status(), 'finished');
});
