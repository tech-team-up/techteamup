import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask } from '../src/db.js';
import { createApp } from '../src/server.js';
import { endedCards, shownHistory } from '../src/shown.js';
import { pastEntries, threadHtml } from '../src/views.js';
import { quiet, setup, WAIT } from './helpers.js';

// Nothing the page has shown the owner is dropped. A card that ends (answered, replaced, or the task
// moved on) goes back into the task's conversation with how it ended; a context sent with any other
// status is the card's latest note, kept until a newer one replaces it; earlier notes, results and
// summaries stay viewable. The case that made it: a long shortlist on a Needs you card vanished the
// moment the task moved to Waiting, while the owner was still reading it.

const SHORTLIST = [
  'Twelve lamps worth a look, best first:',
  '1. Brass desk lamp, £95, seller lamp-house',
  '2. Smith & Sons floor lamp, £130, seller north-lights',
  ...Array.from({ length: 10 }, (_, i) => `${i + 3}. Lamp ${i + 3}, £${60 + i * 10}`),
  '```Offer to lamp-house',
  'Would you take £80 for it?',
  '```',
].join('\n');

async function fixture(t) {
  const f = setup();
  t.after(() => f.tasks.stop());
  await f.tasks.create({ brand: 'SC', title: 'Find a lamp', brief: 'Find a good lamp', start: false });
  return f;
}

test('a card whose task moves to Waiting is kept with its full context and how it ended', async (t) => {
  const { db, tasks } = await fixture(t);
  tasks.update('SC-1', { status: 'needs_you', summary: 'Shortlist ready', needs: 'Pick the lamps you like', context: SHORTLIST, options: ['These two', 'Show me more'] });
  const r = tasks.update('SC-1', { status: 'waiting', summary: 'Two offers out', ...WAIT({ waiting_on: 'Two lamp sellers', question_settled: 'Jordan made two offers on the shop site' }) });
  assert.equal(r.context_not_kept, undefined, 'no longer dropped');
  const task = getTask(db, 'SC-1');
  const cards = endedCards(db, task.id);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].context, SHORTLIST, 'the whole context is kept');
  assert.equal(cards[0].outcome, 'superseded');
  assert.equal(cards[0].ended_status, 'settled');
  const html = pastEntries(cards, shownHistory(db, task.id)).map((e) => e.html).join('');
  assert.match(html, /Card from/);
  assert.match(html, /Settled: Jordan made two offers on the shop site/);
  assert.match(html, /<details open>/, 'the newest unanswered card shows open');
  assert.match(html, /Smith &amp; Sons floor lamp/);
  assert.match(html, /class="copybox"[\s\S]*Offer to lamp-house[\s\S]*data-copy/, 'its copy box still has its Copy button');
});

test('a card left for Working without an answer says so', async (t) => {
  const { db, tasks } = await fixture(t);
  tasks.update('SC-1', { status: 'needs_you', summary: 's', needs: 'Pick one', context: 'Long list', options: ['A', 'B'] });
  tasks.update('SC-1', { status: 'working', summary: 'Carrying on' });
  const html = pastEntries(endedCards(db, getTask(db, 'SC-1').id)).map((e) => e.html).join('');
  assert.match(html, /Not answered: the task went back to Working/);
});

test('an answered card is kept, folded, with the answer', async (t) => {
  const { db, tasks } = await fixture(t);
  tasks.update('SC-1', { status: 'needs_you', summary: 's', needs: 'Send the offer?', context: 'Offer £80', action: 'Send the offer' });
  await tasks.message('SC-1', 'Go ahead: Send the offer');
  const html = pastEntries(endedCards(db, getTask(db, 'SC-1').id)).map((e) => e.html).join('');
  assert.match(html, /Approved: Send the offer/);
  assert.doesNotMatch(html, /<details open>/, 'an answered card folds to its first line');
  assert.match(html, /Offer £80/, 'its context is still there when opened');
});

test('a card replaced by a new card is kept; moving between questions of an open set is not an ending', async (t) => {
  const { db, tasks } = await fixture(t);
  tasks.update('SC-1', { status: 'needs_you', summary: 's', needs: 'First question', context: 'A', options: ['Yes', 'No'] });
  tasks.update('SC-1', { status: 'needs_you', summary: 's', needs: 'Second question', context: 'B', options: ['Yes', 'No'] });
  const id = getTask(db, 'SC-1').id;
  assert.deepEqual(endedCards(db, id).map((d) => [d.needs, d.ended_status]), [['First question', 'replaced']]);
  tasks.update('SC-1', { status: 'needs_you', needs: 'Two decisions', summary: 's', questions: [{ question: 'Q1?', options: ['Yes', 'No'] }, { question: 'Q2?', options: ['Yes', 'No'] }] });
  await tasks.questionMove('SC-1', 'skip');
  await tasks.questionMove('SC-1', 'back');
  assert.ok(endedCards(db, id).every((d) => d.ended_status !== 'question'), 'skip/back inside the set is not shown as an ended card');
});

test('context with Working, Waiting or review is the latest note; a newer one replaces it and the old one is kept', async (t) => {
  const { db, tasks } = await fixture(t);
  tasks.update('SC-1', { status: 'waiting', summary: 'Offers out', context: 'Offer 1: £80 to lamp-house', ...WAIT() });
  assert.equal(getTask(db, 'SC-1').context, 'Offer 1: £80 to lamp-house');
  tasks.update('SC-1', { summary: 'Checked: nothing yet' });
  assert.equal(getTask(db, 'SC-1').context, 'Offer 1: £80 to lamp-house', 'a summary-only update leaves the note');
  tasks.update('SC-1', { status: 'working', summary: 'Seller countered' });
  assert.equal(getTask(db, 'SC-1').context, 'Offer 1: £80 to lamp-house', 'it stays the latest note across a status change');
  tasks.update('SC-1', { status: 'working', summary: 's', context: 'Counter: £90' });
  const h = shownHistory(db, getTask(db, 'SC-1').id);
  assert.deepEqual(h.notes.map((n) => n.text), ['Offer 1: £80 to lamp-house']);
  assert.ok(h.noteAt, 'the note now showing has its time');
  const html = pastEntries([], h).map((e) => e.html).join('');
  assert.match(html, /Note on the card from/);
  assert.match(html, /Replaced by a newer note|Taken off when the task/);
  tasks.update('SC-1', { status: 'working', summary: 's', context: '' });
  assert.equal(getTask(db, 'SC-1').context, '', '"" takes it off');
  assert.equal(shownHistory(db, getTask(db, 'SC-1').id).notes.length, 2);
});

test('going to Needs you ends a note (kept); leaving Needs you without context ends the card (kept), never carried as a note', async (t) => {
  const { db, tasks } = await fixture(t);
  tasks.update('SC-1', { status: 'working', summary: 's', context: 'Working note' });
  tasks.update('SC-1', { status: 'needs_you', summary: 's', needs: 'Decide', context: 'Card detail', options: ['A', 'B'] });
  tasks.update('SC-1', { status: 'working', summary: 's' });
  const id = getTask(db, 'SC-1').id;
  assert.equal(getTask(db, 'SC-1').context, '');
  assert.deepEqual(shownHistory(db, id).notes.map((n) => n.text), ['Working note']);
  assert.deepEqual(endedCards(db, id).map((d) => d.context), ['Card detail']);
});

test('approving a review keeps its note and every earlier result and summary', async (t) => {
  const { db, tasks } = await fixture(t);
  tasks.update('SC-1', { status: 'review', summary: 'Bought it', result: 'First result', purpose: 'p', next_step: 'nothing', context: 'Receipt filed' });
  tasks.update('SC-1', { status: 'review', summary: 'Bought it, receipt filed', result: 'Second result', purpose: 'p', next_step: 'nothing' });
  tasks.approve('SC-1');
  const h = shownHistory(db, getTask(db, 'SC-1').id);
  assert.deepEqual(h.results.map((r) => r.text), ['First result']);
  assert.deepEqual(h.notes.map((r) => [r.text, r.ended_status]), [['Receipt filed', 'done']]);
  assert.deepEqual(h.summaries.map((r) => r.text), ['Bought it'], 'earlier summaries, newest first');
});

test('the task page shows the ended card in the conversation and the latest note on the card', async (t) => {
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
  await ctx.tasks.create({ brand: 'SC', title: 'Find a lamp', brief: 'Find a good lamp', start: false });
  ctx.tasks.update('SC-1', { status: 'needs_you', summary: 'Shortlist ready', needs: 'Pick the lamps you like', context: SHORTLIST, options: ['These two', 'Show me more'] });
  ctx.tasks.update('SC-1', { status: 'waiting', summary: 'Two offers out', context: 'Offers: £80 and £120', ...WAIT({ waiting_on: 'Two lamp sellers', question_settled: 'Jordan made two offers on the shop site' }) });
  const page = await (await fetch(`${base}/t/SC-1`)).text();
  assert.match(page, /class="t-sys t-past t-past-card"/);
  assert.match(page, /Lamp 12, £150/, 'the whole shortlist is in the conversation');
  assert.match(page, /class="know k-note note-card"[\s\S]*Latest note[\s\S]*Offers: £80 and £120/);
  assert.match(page, /Earlier summaries \(1\)/);
  const part = await (await fetch(`${base}/t/SC-1/partial`)).json();
  assert.match(part.thread, /Settled: Jordan made two offers on the shop site/, 'the live refresh carries it too');
  assert.match(part.top, /Latest note/);
});

test('an ended card sits in the conversation at the time it ended', () => {
  const card = { id: 1, asked_at: 1000, answered_at: 5000, needs: 'Pick', context: 'Long list', action: '', options: '[]', outcome: 'superseded', ended_status: 'waiting' };
  const entries = pastEntries([card]);
  assert.equal(entries[0].ts, 5000);
  const html = threadHtml([{ kind: 'assistant', text: 'Before', ts: 2000 }, { kind: 'assistant', text: 'After', ts: 6000 }], { checks: entries });
  assert.ok(html.indexOf('Before') < html.indexOf('Long list') && html.indexOf('Long list') < html.indexOf('After'));
});
