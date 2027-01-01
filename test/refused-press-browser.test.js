/* global document */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { pageReady, quiet, setup, untilSettled } from './helpers.js';

// A press refused because the card had changed: the page brings the card now up and says why, and the
// reason is still there once the page has caught up. It used to be drawn over at once, so the press looked
// as if it had done nothing, and the next one approved what had changed.
test('the reason a press was refused stays on the card, and goes once it is answered', { timeout: 120000 }, async (t) => {
  const ctx = setup();
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  let browser;
  t.after(async () => {
    await browser?.close();
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  const page = await (await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } })).newPage();
  const base = `http://127.0.0.1:${server.address().port}`;
  const LIVE = /\/(live|events|partial|live-list)(\?.*)?$/;
  const { ref } = await ctx.tasks.create({ brand: 'SC', title: 'Quote', brief: 'b', start: false });
  const two = (a) => [{ question: a, options: ['Yes', 'No'] }, { question: 'And then?', options: ['Yes', 'No'] }];
  const cases = [
    [{ status: 'review', summary: 's', result: 'It is £100', purpose: 'p' }, { status: 'review', summary: 's', result: 'It is £900', purpose: 'p' }, 'form.approve button', /nothing was approved/, '£900'],
    [{ status: 'needs_you', needs: 'A', questions: two('Print in blue?') }, { status: 'needs_you', needs: 'B', questions: two('Delete the photos?') }, 'form.answer.q button', /nothing was sent/, 'Delete the photos?'],
  ];
  for (const [before, after, button, why, shows] of cases) {
    ctx.tasks.update(ref, before);
    await page.route(LIVE, (r) => r.abort()); // a phone that has been asleep
    await page.goto(`${base}/t/${ref}`);
    await pageReady(page);
    await page.waitForTimeout(1000); // question buttons ignore a tap in their first moment
    await untilSettled(page); // and decision buttons one while they are still moving
    ctx.tasks.update(ref, after);
    await page.locator(button).first().click();
    const note = page.locator('.decide-box .warn[role=alert]');
    await note.waitFor(); // said at once, while the page still can't fetch the new card
    await page.unroute(LIVE);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))); // the phone is awake again
    await page.locator('.decide-box', { hasText: shows }).waitFor();
    ctx.tasks.hub.emit(`task:${getTask(ctx.db, ref).id}`, { type: 'task' }); // and through later refreshes
    await page.waitForTimeout(1500);
    assert.match(await note.innerText(), why);
    assert.notEqual(getTask(ctx.db, ref).status, 'done');
    await untilSettled(page);
    await page.locator(button).first().click();
    await note.waitFor({ state: 'detached' });
  }
});

// The same on the cards in the list, where no task is open to keep the reason: the redraw that follows a
// refused press, or the next live update after one that failed, took it away.
test('why a press on a card in the list did not go stays on screen while the list is redrawn', { timeout: 300000 }, async (t) => {
  const ctx = setup();
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  let browser;
  t.after(async () => {
    await browser?.close();
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  const page = await (await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } })).newPage();
  const { ref } = await ctx.tasks.create({ brand: 'SC', title: 'Quote', brief: 'b', start: false });
  const id = getTask(ctx.db, ref).id;
  const LIVE = /\/(live|events|partial|live-list)(\?.*)?$/;
  const review = (result) => ({ status: 'review', summary: result, result, purpose: 'p' });
  const pick = (needs) => ({ status: 'needs_you', needs, options: ['Blue', 'Red'] });
  const several = (q) => ({ status: 'needs_you', needs: q, questions: [q, 'And then?'].map((question) => ({ question, options: ['Yes', 'No'] })) });
  const cases = [
    [review('It is £100'), review('It is £900'), 'form.approve button', /nothing was approved/, /Not sent/, '£900'],
    [pick('Which paint?'), pick('Which door?'), 'form.answer button', /nothing was sent/, /Not sent/, 'Which door?'],
    [several('Print in blue?'), several('Delete the photos?'), 'form.answer.q button', /nothing was sent/, /Not sent/, 'Delete the photos?'],
  ];
  const card = page.locator(`.card:has(a[href*="${ref}"])`).first();
  const drawn = async () => {
    const r = page.waitForResponse(/\/live-list/);
    ctx.tasks.hub.emit(`task:${id}`, { type: 'task' });
    ctx.tasks.hub.emit('any', { type: 'task', id });
    await r;
    await page.waitForTimeout(600);
  };
  const says = async (why) => {
    const seen = await page.locator('.warn, .mi-toast, .mi-toasts > *').evaluateAll((all) => all.filter((e) => e.checkVisibility()).map((e) => e.textContent));
    assert.match(seen.join(' | '), why);
  };
  for (const [before, after, button, refused, failed, shows] of cases) {
    ctx.tasks.update(ref, before);
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await pageReady(page);
    await page.waitForTimeout(1000);
    await untilSettled(page);
    // No answer from the server: said, still there after an update, and the buttons are back.
    const POST = new RegExp(`/t/${ref}/(message|approve|answer)`);
    await page.route(POST, (r) => r.fulfill({ status: 500, body: '' }));
    await card.locator(button).first().click();
    await page.waitForTimeout(300);
    ctx.tasks.update(ref, { summary: `Looked again at ${before.needs || before.result}` });
    await drawn();
    await says(failed);
    await page.unroute(POST);
    // Changed while this page was asleep: refused, and the card now up is drawn with the reason beside it.
    await page.route(LIVE, (r) => r.abort());
    ctx.tasks.update(ref, after);
    await untilSettled(page);
    await card.locator(button).first().click();
    await page.unroute(LIVE);
    await page.waitForTimeout(300);
    await drawn();
    await card.filter({ hasText: shows }).waitFor();
    await says(refused);
    assert.equal(getTask(ctx.db, ref).status, before.status, 'nothing went');
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${cases.findIndex((c) => c[0] === before)}.png` });
  }
  // Pressed again and taken: the old reason goes with the press.
  await page.route(/\/message$/, (r) => r.abort(), { times: 1 });
  await untilSettled(page);
  await card.locator('form.answer.q button').first().click();
  const line = page.locator('.mi-toast.bad');
  await line.filter({ hasText: 'Not sent' }).waitFor();
  await untilSettled(page);
  await card.locator('form.answer.q button').first().click();
  await line.waitFor({ state: 'detached', timeout: 4000 });
  await card.filter({ hasText: 'And then?' }).waitFor();
  // The same failure in the open task: by its buttons, through an update.
  await page.goto(`http://127.0.0.1:${server.address().port}/t/${ref}`);
  await pageReady(page);
  await page.waitForTimeout(1000);
  await untilSettled(page);
  await page.route(/\/message$/, (r) => r.abort());
  await page.locator('form.answer.q button').first().click();
  const note = page.locator('.decide-box .warn[role=alert]');
  await note.waitFor();
  ctx.tasks.hub.emit(`task:${id}`, { type: 'task' });
  await page.waitForTimeout(1500);
  assert.match(await note.innerText(), /^Not sent\. .*Tap it again\.$/);
});
