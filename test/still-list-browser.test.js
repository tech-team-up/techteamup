/* global document, window */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { answerSender, createHeldYes } from '../src/heldyes.js';
import { pageSettled, quiet, setup, tapSettled, until, untilSettled, WAIT } from './helpers.js';

// The Tasks list keeps still while it is read (public/steady.js), and an answer shows the moment it is tapped, whatever the
// server is doing (public/answer.js). On a busy morning the Working list jumped 37 times in 12 minutes, by up to
// 140 pixels at a time, and a card waited for the server before it said anything.
const PHONE = { viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true };
const DESKTOP = { viewport: { width: 1440, height: 900 } };

async function start(t, opts, { needs = 4, working = 10, tab = 'needs_you', path = '', worker = false } = {}) {
  const { db, tasks, adapter } = setup();
  const add = async (title, set) => {
    const { ref } = await tasks.create({ brand: 'Harbour Coffee', title, brief: 'b', start: false });
    tasks.update(ref, set);
    return ref;
  };
  const ask = (title) => add(title, { status: 'needs_you', needs: `OK the email for ${title}?`, summary: 's', action: `Email ${title}`, context: `To: ${title}\nSubject: Hello\n\nThe proof is ready.` });
  const job = (title, mins = 30) => add(title, { status: 'working', summary: 'Reading the figures.', estimate_minutes: mins });
  const cards = [];
  for (let i = 0; i < needs; i++) cards.unshift(await ask(`Card ${i + 1}`));
  const jobs = [];
  for (let i = 0; i < working; i++) jobs.push(await job(`Job ${i + 1}`, 30 + i * 10));
  const held = createHeldYes({ db, waitMs: 60_000, log: quiet, send: { answer: answerSender({ db, tasks }) }, onChange: (r) => tasks.changed(r.task_id) });
  tasks.heldYesBy(held);
  const app = createApp({ db, tasks, heldYes: held, adapter, log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    held.stop();
    tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', timeout: 30_000 });
  t.after(() => browser.close());
  const context = await browser.newContext({ ...opts, serviceWorkers: worker ? 'allow' : 'block' });
  const page = await context.newPage();
  await page.addInitScript(() => {
    window.__moved = [];
    new PerformanceObserver((l) => window.__moved.push(...l.getEntries().map((e) => ({ v: e.value, what: e.sources.map((s) => s.node?.className || s.node?.nodeName) })))).observe({ type: 'layout-shift', buffered: true });
  });
  await page.goto(`http://127.0.0.1:${server.address().port}${path || `/?tab=${tab}`}`);
  await pageSettled(page);
  const moved = async () => (await page.evaluate(() => window.__moved.splice(0))).filter((m) => m.v > 0.0005);
  // Until the page has drawn what the server now has.
  const drawn = async (words) => page.waitForFunction((w) => document.querySelector('[data-live-list]').__html?.includes(w), words, { timeout: 15_000 });
  const card = (ref) => page.locator(`[data-key="card-${ref}"]`);
  const yes = (ref) => `form.answer[action="/t/${ref}/message"] .primary`;
  return { db, tasks, adapter, held, context, page, cards, jobs, ask, job, moved, drawn, card, yes };
}

for (const [size, opts] of Object.entries({ phone: PHONE, computer: DESKTOP })) {
  test(`${size}: nothing on screen moves as the page opens, or as work starts, changes order and changes its words, and what ends leaves`, { timeout: 180_000 }, async (t) => {
    const x = await start(t, opts, { tab: 'working' });
    assert.deepEqual(await x.moved(), [], 'as it opens');
    const top = () => x.page.evaluate(() => [...document.querySelectorAll('[data-panel="working"] a.row')].slice(0, 4).map((r) => [r.dataset.task, Math.round(r.getBoundingClientRect().top)]));
    const was = await top();
    await x.page.mouse.move(200, 400);
    await x.job('New job', 1);
    await x.drawn('New job');
    x.tasks.update(x.jobs[1], { summary: 'Now reading the whole of the March figures and comparing them with the ones sent by the accountant last week, the week before that and in January.' });
    await x.drawn('comparing them');
    x.tasks.update(x.jobs[5], { estimate_minutes: 2, summary: 'Nearly there now.' });
    await x.drawn('Nearly there now');
    await x.page.waitForTimeout(300);
    assert.deepEqual(await top(), was, 'the same rows at the same places');
    assert.deepEqual(await x.moved(), [], 'and nothing else moved either');
    assert.match(await x.page.locator(`[data-panel="working"] a.row[data-task="${x.jobs[1]}"]`).innerText(), /comparing them/, 'the words are up to date');
    assert.equal(await x.page.locator('.list-news').innerText(), '1 new');
    // Its button is whole, not under the bar at the top, wherever the list is scrolled to.
    for (const y of [0, 260]) {
      await x.page.evaluate((to) => [document.scrollingElement, document.querySelector('.col-list')].forEach((e) => e?.scrollTo(0, to)), y);
      await x.page.waitForTimeout(250);
      assert.equal(await x.page.evaluate(() => {
        const r = document.querySelector('.list-news button').getBoundingClientRect();
        return [[r.left + 14, r.top + 1], [r.right - 14, r.bottom - 1]].every(([a, b]) => document.elementFromPoint(a, b)?.closest('.list-news'));
      }), true, `scrolled ${y}`);
    }
    await x.page.evaluate(() => [document.scrollingElement, document.querySelector('.col-list')].forEach((e) => e?.scrollTo(0, 0)));
    await x.page.waitForTimeout(250);
    // One in the middle goes to another tab: it is gone from this one, and only what was below it moves, up into its place.
    const [a, b, c] = await top();
    x.tasks.update(b[0], { status: 'waiting', ...WAIT(), summary: 'Waiting on Bob' });
    await x.drawn('Waiting on Bob');
    await x.page.waitForTimeout(500);
    assert.deepEqual((await top()).slice(0, 2), [a, [c[0], b[1]]]);
    assert.equal(await x.page.locator(`[data-panel="working"] [data-task="${b[0]}"]`).count(), 0);
    assert.equal(await x.page.locator('.list-news').innerText(), '1 new', 'what is new still waits');
    await x.page.locator('.list-news button').click();
    await x.page.waitForFunction(() => !document.querySelector('.list-news'));
    const list = () => x.page.locator('[data-panel="working"] a.row').evaluateAll((l) => l.map((r) => r.querySelector('.row-title').textContent));
    const now = await list();
    assert.ok(now.includes('New job') && now.length === 10, now.join(', '));
    await x.page.reload();
    await pageSettled(x.page);
    assert.deepEqual(now, await list(), 'the same list as a page just opened');
  });

  test(`${size}: what leaves while the list is scrolled moves nothing above it, a card that stopped asking goes too, and the last one leaves the list empty`, { timeout: 180_000 }, async (t) => {
    const x = await start(t, opts, { needs: 2, working: 30, tab: 'working' });
    const rows = () => x.page.evaluate(() => [...document.querySelectorAll('[data-panel="working"] a.row')].map((r) => [r.dataset.task, Math.round(r.getBoundingClientRect().top)]).filter(([, y]) => y > 120 && y < window.innerHeight - 160));
    await x.page.locator('[data-panel="working"] a.row').nth(12).evaluate((r) => r.scrollIntoView({ block: 'start' }));
    await x.page.waitForTimeout(300);
    const was = await rows();
    const at = was.length - 2;
    x.tasks.update(was[at][0], { status: 'waiting', ...WAIT(), summary: 'Waiting on Bob' });
    await x.drawn('Waiting on Bob');
    await x.page.waitForTimeout(500);
    assert.deepEqual((await rows()).slice(0, at + 1), [...was.slice(0, at), [was[at + 1][0], was[at][1]]]);
    await x.page.locator('#tab-needs_you').click();
    await x.card(x.cards[0]).waitFor();
    await x.page.waitForTimeout(1100); // the tab was just opened: until then it is drawn whole
    x.tasks.update(x.cards[0], { status: 'waiting', ...WAIT(), question_settled: 'Settled by phone', summary: 'Waiting on Ann' });
    await x.drawn('Waiting on Ann');
    await x.page.waitForTimeout(300);
    assert.equal(await x.card(x.cards[0]).count(), 0);
    assert.equal(await x.card(x.cards[1]).isVisible(), true);
    x.tasks.update(x.cards[1], { status: 'waiting', ...WAIT(), question_settled: 'Settled by phone', summary: 'Waiting on Cat' });
    await x.page.locator('[data-panel="needs_you"]').getByText('Nothing needs you.').waitFor();
    assert.equal(await x.card(x.cards[1]).count(), 0);
  });

  test(`${size}: a tapped yes shows with its Undo before the server has heard of it, and the next card stays put`, { timeout: 180_000 }, async (t) => {
    const x = await start(t, opts);
    const [first, second] = x.cards;
    let go;
    await x.page.route('**/message', async (r) => {
      await new Promise((ok) => (go = ok));
      await r.continue();
    });
    await x.page.evaluate(() => {
      document.addEventListener('click', () => (window.__tap = performance.now()), { once: true, capture: true });
      new window.MutationObserver(() => document.querySelector('.card.away') && (window.__gone ??= performance.now())).observe(document.body, { childList: true, subtree: true, attributes: true });
      new window.MutationObserver(() => document.querySelector('.mi-toast button') && document.querySelector('.card.away') && (window.__shown ??= performance.now())).observe(document.body, { childList: true, subtree: true, attributes: true });
    });
    await tapSettled(x.page, x.yes(first));
    await x.page.waitForFunction(() => window.__shown);
    // The card first, in the same step as the tap; its line a frame after.
    const { took, line } = await x.page.evaluate(() => ({ took: window.__gone - window.__tap, line: window.__shown - window.__tap }));
    assert.ok(took < 100 && line < 400, `card ${Math.round(took)} ms, line ${Math.round(line)} ms from the tap`);
    assert.equal(await x.card(first).isVisible(), false);
    assert.equal(await x.page.locator('#tab-needs_you .tab-n').innerText(), '3');
    assert.match(await x.page.locator('.mi-toast').innerText(), /^Approved\s+Card 4\s+Undo$/);
    await x.page.waitForTimeout(400); // the cards have slid into place
    const at = (await x.card(second).boundingBox()).y;
    await x.moved();
    await x.ask('Late card'); // a live update while the answer is still on its way
    await x.drawn('Late card');
    assert.equal(await x.card(first).isVisible(), false, 'not put back by a list from before the answer');
    await until(() => go);
    go();
    await x.page.waitForFunction(() => document.querySelector('.card.away')?.__told);
    await until(() => x.held.pending(`t${getTask(x.db, first).id}`));
    await x.page.waitForTimeout(1200);
    assert.equal(Math.round((await x.card(second).boundingBox()).y), Math.round(at));
    assert.deepEqual(await x.moved(), []);
    await x.page.locator('.mi-toast button').click();
    await x.card(first).waitFor();
    assert.equal(getTask(x.db, first).status, 'needs_you');
    assert.equal(x.adapter.runs.length, 0);
  });

  test(`${size}: an answer that can't be saved brings the card back and says why, and a double tap answers once`, { timeout: 180_000 }, async (t) => {
    const x = await start(t, opts);
    const [first, second] = x.cards;
    await x.page.route('**/message', (r) => r.fulfill({ status: 400, contentType: 'application/json', body: '{"error":"The disk is full"}' }));
    await tapSettled(x.page, x.yes(first));
    await x.card(first).getByText('Not sent. The disk is full').waitFor();
    assert.equal(await x.card(first).locator('.primary').isEnabled(), true);
    assert.equal(await x.page.locator('.mi-toast', { hasText: 'Approved' }).count(), 0);
    await x.page.unroute('**/message');
    const box = await x.card(first).locator('.primary').boundingBox();
    await untilSettled(x.page);
    // Three quick taps in one spot: the next card has slid under the finger by the second.
    for (let i = 0; i < 3; i++) await x.page.mouse.click(box.x + 20, box.y + 20);
    await until(() => x.held.pending(`t${getTask(x.db, first).id}`));
    await x.page.waitForTimeout(300);
    assert.equal(x.held.pending(`t${getTask(x.db, second).id}`), null);
    assert.match(x.page.url(), /tab=needs_you/, 'nor was the next one opened');
    await x.held.first(`t${getTask(x.db, first).id}`);
    await until(() => x.adapter.runs.length === 1);
  });
}

test('on a card\'s own page the answer shows at once too, and a send that never lands gives the buttons back', { timeout: 180_000 }, async (t) => {
  const x = await start(t, PHONE, { path: '/?tab=needs_you' });
  const [ref] = x.cards;
  await x.page.goto(x.page.url().replace(/\/\?.*/, `/t/${ref}`));
  await pageSettled(x.page);
  let fail = false;
  await x.page.route('**/message', (r) => (fail ? r.fulfill({ status: 403, contentType: 'application/json', body: '{"error":"Signed out"}' }) : new Promise((ok) => setTimeout(ok, 1500)).then(() => r.continue())));
  await tapSettled(x.page, x.yes(ref));
  await x.page.locator('.decide-box .answered').first().waitFor({ timeout: 1000 });
  assert.equal(await x.page.locator(x.yes(ref)).isVisible(), false);
  await x.page.locator('.mi-toast button').click(); // before the server has answered
  await x.page.locator('.mi-toast', { hasText: 'Undone. Nothing was sent.' }).waitFor();
  await x.page.locator(x.yes(ref)).waitFor();
  fail = true;
  await tapSettled(x.page, x.yes(ref));
  await x.page.locator('.decide-box').getByText('Not sent. Signed out').waitFor();
  assert.equal(await x.page.locator(x.yes(ref)).isVisible(), true);
  assert.equal(x.adapter.runs.length, 0);
});

test('closed while an answer is still on its way: the card says at the next visit that it did not go, and one that went says nothing', { timeout: 120_000 }, async (t) => {
  const x = await start(t, PHONE);
  const [lost, went] = x.cards;
  await x.page.route('**/message', (r) => r.fulfill({ status: 503, body: '' }));
  await tapSettled(x.page, x.yes(lost));
  await x.page.locator('.mi-toast', { hasText: 'Still sending' }).waitFor();
  await x.page.reload();
  await x.card(lost).getByText('Not sent. The app closed before “Email Card 4” went.').waitFor();
  await x.page.unroute('**/message');
  assert.equal(x.adapter.runs.length, 0, 'nothing goes by itself');
  await tapSettled(x.page, x.yes(went));
  await until(() => x.held.pending(`t${getTask(x.db, went).id}`));
  await x.page.waitForFunction(() => !localStorage.getItem('answers:going'));
  await x.page.reload();
  await x.page.waitForTimeout(4000);
  assert.equal(await x.page.locator('.warn', { hasText: 'Not sent' }).count(), 0);
});

test('an answer that arrived is never called unsent: not from the copy kept for opening offline, nor by a second window', { timeout: 180_000 }, async (t) => {
  const x = await start(t, PHONE, { worker: true });
  const [first, second] = x.cards;
  const url = x.page.url();
  const said = (p) => p.locator('.warn, .mi-toast', { hasText: 'The app closed before' }).count();
  const noted = (p) => p.evaluate(() => !!localStorage.getItem('answers:going'));
  await x.page.waitForFunction(() => navigator.serviceWorker.controller);
  await x.page.goto(url); // the copy it keeps
  await pageSettled(x.page);
  // A second window, opened while the first is still trying.
  await x.page.route('**/message', (r) => r.fulfill({ status: 503, body: '' }));
  await tapSettled(x.page, x.yes(second));
  await x.page.locator('.mi-toast', { hasText: 'Still sending' }).waitFor();
  const two = await x.page.context().newPage();
  await two.goto(url);
  await two.waitForTimeout(4500);
  assert.equal(await said(two), 0, 'the first window is still sending it');
  await x.page.unroute('**/message');
  await until(() => x.held.pending(`t${getTask(x.db, second).id}`));
  await x.page.waitForFunction(() => !localStorage.getItem('answers:going'));
  await x.page.close();
  // Taken by the server, the reply lost, the page closed, and then no server to ask.
  await two.route('**/message', async (r) => {
    await r.fetch();
    await r.abort();
  });
  await tapSettled(two, x.yes(first));
  await until(() => x.held.pending(`t${getTask(x.db, first).id}`));
  await two.close();
  const three = await x.context.newPage();
  await x.context.setOffline(true);
  await three.goto(url);
  await three.waitForTimeout(4500);
  assert.equal(await said(three), 0, 'nothing is said that the server has not said');
  assert.equal(await noted(three), true, 'it is looked at again');
  await x.context.setOffline(false);
  await three.reload();
  await three.waitForFunction(() => !localStorage.getItem('answers:going'), null, { timeout: 15_000 });
  assert.equal(await said(three), 0);
});

test('with less motion asked for, an answered card goes with no movement', { timeout: 120_000 }, async (t) => {
  const x = await start(t, { ...PHONE, reducedMotion: 'reduce' });
  await x.page.evaluate(() => new window.MutationObserver(() => (document.querySelector('.answer-ghost') || document.getAnimations().some((a) => a.effect?.target?.closest?.('.card'))) && (window.__flew = true)).observe(document.body, { childList: true, subtree: true, attributes: true }));
  await tapSettled(x.page, x.yes(x.cards[0]));
  await x.page.locator('.mi-toast button').waitFor();
  assert.equal(await x.card(x.cards[0]).isVisible(), false);
  assert.equal(await x.page.evaluate(() => !!window.__flew), false);
});
