/* global document, history, innerHeight */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { createRepeats } from '../src/repeats.js';
import { createUrgent } from '../src/urgent.js';
import { pageReady, quiet, setup, tapSettled } from './helpers.js';

async function rig(t, { width = 390, height = 844, ...ctxOpts } = {}, launch = {}) {
  const ctx = setup();
  const urgent = createUrgent({ db: ctx.db, log: quiet, changed: () => ctx.tasks.hub.emit('any', { type: 'urgent' }), deliver: () => {} });
  const repeats = createRepeats({ db: ctx.db, tasks: ctx.tasks, log: quiet });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, urgent, repeats, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  let browser;
  t.after(async () => {
    await browser?.close();
    ctx.tasks.stop();
    urgent.stop();
    server.closeAllConnections();
    server.close();
  });
  browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', timeout: 60_000, ...launch });
  const page = await (await browser.newContext({ serviceWorkers: 'block', viewport: { width, height }, ...ctxOpts })).newPage();
  const base = `http://127.0.0.1:${server.address().port}`;
  const go = async (p) => {
    await page.goto(base + p);
    await pageReady(page);
  };
  const back = async () => {
    await page.evaluate(() => void setTimeout(() => history.back(), 20));
    await page.waitForTimeout(300);
  };
  const make = async (title, up) => {
    const { ref } = await ctx.tasks.create({ brand: 'SC', title, brief: 'b', start: false, notify: false });
    if (up) ctx.tasks.update(ref, up);
    return ref;
  };
  return { ...ctx, urgent, repeats, page, go, back, make, base };
}

// The browser draws a page gone back to as it was: an answered request was up again with its buttons on.
for (const [how, launch] of [['kept whole by the browser', { ignoreDefaultArgs: ['--disable-back-forward-cache'] }], ['drawn again from its copy', {}]]) {
  test(`the phone's Back to a page never leaves an answered request on it (${how})`, { timeout: 120000 }, async (t) => {
    const x = await rig(t, {}, launch);
    const [a, b] = [await x.make('Lamps'), await x.make('Banners')];
    const { id } = x.urgent.raise({ ref: a, question: 'Which slot?', options: ['Morning', 'Evening'] });
    await x.go(`/t/${a}`);
    await x.page.locator('.ucard:visible').waitFor();
    await x.go(`/t/${b}`);
    x.urgent.answer(id, 'Morning');
    await x.back();
    await x.page.waitForURL(`**/t/${a}`, { waitUntil: 'commit' });
    await x.page.waitForFunction(() => ![...document.querySelectorAll('.ucard')].some((c) => c.checkVisibility()), null, { timeout: 5000 });
  });
}

test('Esc on a computer closes the menu and leaves its task open; Tab out of the menu closes it', { timeout: 120000 }, async (t) => {
  const x = await rig(t, { width: 1366, height: 850 });
  const ref = await x.make('Banners');
  await x.go(`/t/${ref}`);
  const more = x.page.locator('button[aria-label="Change this task"]');
  const items = x.page.locator('.mi-m [role=menuitem]');
  await more.click();
  await items.first().waitFor();
  const n = await items.count();
  for (let i = 0; i < n; i++) await x.page.keyboard.press('Tab');
  await items.first().waitFor({ state: 'detached' });
  await more.click();
  await items.first().waitFor();
  await x.page.locator('.task-top h1, .title-row h1').last().focus().catch(() => {});
  await x.page.evaluate(() => document.activeElement.blur());
  await x.page.keyboard.press('Escape');
  await items.first().waitFor({ state: 'detached' });
  assert.equal(new URL(x.page.url()).pathname, `/t/${ref}`);
  // The clock beside Send is the same (the phone's Back goes by the same watcher as Esc).
  const later = x.page.locator('.composer details.later');
  await later.locator('summary').click();
  await x.page.keyboard.press('Escape');
  await x.page.waitForFunction(() => !document.querySelector('.composer details.later').open);
  assert.equal(new URL(x.page.url()).pathname, `/t/${ref}`);
});

test('Approve offers Undo, which brings the result back for review', { timeout: 120000 }, async (t) => {
  const x = await rig(t);
  const ref = await x.make('Couriers', { status: 'review', summary: 's', result: 'Northline', purpose: 'p', next_step: 'nothing' });
  await x.go(`/t/${ref}`);
  await tapSettled(x.page, 'form.approve button.primary');
  const line = x.page.locator('.mi-toast', { hasText: 'Approved' });
  await line.waitFor();
  assert.equal(getTask(x.db, ref).status, 'done');
  await x.page.waitForFunction(() => {
    const box = document.querySelector('.composer').getBoundingClientRect();
    return box.height > 0 && document.querySelector('.mi-toasts').getBoundingClientRect().bottom <= box.top;
  }); // clear of the message box that comes back as the card folds away
  await line.getByRole('button', { name: 'Undo' }).click();
  await x.page.locator('form.approve').waitFor();
  assert.equal(getTask(x.db, ref).status, 'review');
});

test('a year typed as 27 becomes 2027 in every date box, and Change on a repeating job comes into view', { timeout: 120000 }, async (t) => {
  const x = await rig(t);
  const ref = await x.make('Sales figures');
  x.repeats.add(getTask(x.db, ref), null, { what: 'List yesterday’s sales', every: 'once', date: '2099-01-05', time: '08:00' });
  await x.go(`/t/${ref}`);
  await x.page.locator('details.repeat > summary').click();
  await x.page.locator('details.rep-edit > summary').click();
  const box = x.page.locator('.rep-form textarea');
  await x.page.waitForFunction(() => {
    const r = document.querySelector('.rep-form textarea').getBoundingClientRect();
    const s = document.querySelector('.task-scroll').getBoundingClientRect();
    return r.top >= 0 && r.bottom <= Math.min(innerHeight, s.top || innerHeight);
  });
  assert.ok(await box.isVisible());
  const date = x.page.locator('.rep-form input[name=date]');
  await date.evaluate((e) => (e.value = '0099-02-06'));
  await date.focus();
  await box.focus();
  assert.equal(await date.inputValue(), '2099-02-06');
  await x.page.locator('details.later summary').last().click();
  const at = x.page.locator('.later-pop input[type=datetime-local]').last();
  // opening it puts in the next whole hour, a moment after the press
  await x.page.waitForFunction(() => [...document.querySelectorAll('.later-pop input[type=datetime-local]')].at(-1).value);
  await at.evaluate((e) => (e.value = '0099-02-06T09:00'));
  await at.press('Enter');
  assert.equal(await at.inputValue(), '2099-02-06T09:00');
});

test('why a form in place was not saved stays under its button through live updates, and goes with the next try', { timeout: 120000 }, async (t) => {
  const x = await rig(t);
  const ref = await x.make('Sales figures');
  x.repeats.add(getTask(x.db, ref), null, { what: 'List the sales', every: 'once', date: '2099-01-05', time: '08:00' });
  await x.go(`/t/${ref}`);
  // An update of the task, as each step of a running turn sends, drawn by the page.
  const update = async () => {
    const drawn = x.page.waitForResponse(/\/partial/);
    x.tasks.hub.emit(`task:${getTask(x.db, ref).id}`, { type: 'task' });
    await drawn;
    await x.page.waitForTimeout(400);
  };
  await x.page.locator('details.repeat > summary').click();
  await x.page.locator('details.rep-edit > summary').click();
  const form = x.page.locator('.rep-form');
  await form.locator('input[name=date]').fill('2020-01-05');
  await form.locator('button.primary').click();
  const why = form.locator('.warn');
  await why.waitFor();
  await update();
  await update();
  assert.match(await why.innerText(), /^Nothing was changed: .* has passed, and it is now/);
  const cut = await why.evaluate((e) => {
    const [r, s] = [e.getBoundingClientRect(), e.closest('.task-scroll')?.getBoundingClientRect()];
    return [r.top >= 0, r.bottom <= innerHeight, document.elementFromPoint(r.left + 20, r.bottom - 8) === e, !!s];
  });
  assert.deepEqual(cut.slice(0, 3), [true, true, true], 'all of it is on screen');
  await form.locator('input[name=date]').fill('2099-02-05');
  await form.locator('button.primary').click();
  await why.waitFor({ state: 'detached' });
  assert.match(x.db.prepare('SELECT rule FROM repeats').get().rule, /2099-02-05/);
});
