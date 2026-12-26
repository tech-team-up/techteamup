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
