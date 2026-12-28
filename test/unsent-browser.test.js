/* global localStorage, window */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { pageReady, quiet, setup, until } from './helpers.js';

async function rig(t) {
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
  browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', timeout: 60_000 });
  const page = await (await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } })).newPage();
  const base = `http://127.0.0.1:${server.address().port}`;
  const go = async (p) => {
    await page.goto(base + p);
    await pageReady(page);
  };
  const say = async (words) => {
    await page.fill('form.composer textarea', words);
    await page.click('form.composer .send');
  };
  const got = (words) => ctx.adapter.runs.filter((r) => r.input.includes(words)).length;
  return { ...ctx, page, go, say, got, lose: () => page.route('**/message', (r) => r.abort()), back: () => page.unroute('**/message') };
}

// Words sent with no signal used to live only in the open page: leaving the task lost them without a word.
test('words sent on a task with no signal go once, from the next page that is up, and the page says so', { timeout: 120000 }, async (t) => {
  const x = await rig(t);
  const { ref } = await x.tasks.create({ brand: 'SC', title: 'Banners', brief: 'b', start: false });
  await x.go(`/t/${ref}`);
  await x.lose();
  await x.say('Add our phone number');
  await x.page.locator('[data-part=outbox] li', { hasText: 'reconnecting' }).waitFor();
  await x.go('/');
  assert.equal(x.got('Add our phone number'), 0);
  await x.back();
  await x.page.evaluate(() => window.dispatchEvent(new Event('online')));
  await until(() => x.got('Add our phone number'));
  assert.match(await x.page.locator('.u-toast').innerText(), /Sent: Add our phone number/);
  assert.equal(await x.page.evaluate(() => localStorage.getItem('unsent')), null);
  await x.go('/');
  assert.equal(x.got('Add our phone number'), 1);
});

test('opened again before they went, they show on the task and go once; what the server refuses says why', { timeout: 120000 }, async (t) => {
  const x = await rig(t);
  const { ref } = await x.tasks.create({ brand: 'SC', title: 'Banners', brief: 'b', start: false });
  await x.go(`/t/${ref}`);
  await x.lose();
  await x.say('Use the blue one');
  await x.page.locator('[data-part=outbox] li', { hasText: 'reconnecting' }).waitFor();
  await x.go(`/t/${ref}`);
  await x.page.locator('[data-part=outbox] li', { hasText: 'Use the blue one' }).waitFor();
  await x.back();
  await until(() => x.got('Use the blue one'));
  await until(async () => (await x.page.evaluate(() => localStorage.getItem('unsent'))) == null);
  await x.go(`/t/${ref}`);
  assert.equal(x.got('Use the blue one'), 1);
  // Refused while another page was up.
  await x.page.evaluate((r) => localStorage.setItem('unsent', JSON.stringify([{ ref: r, text: 'Too late', files: [], receipt: 'kept-000001', me: '', refused: 'That file is gone.' }])), ref);
  await x.go(`/t/${ref}`);
  assert.match(await x.page.locator('[data-part=outbox] li.failed').innerText(), /That file is gone\. Not sent\.[\s\S]*Too late/);
  // Someone else signed in on this device: never sent as theirs.
  await x.page.evaluate((r) => localStorage.setItem('unsent', JSON.stringify([{ ref: r, text: 'Not yours', files: [], receipt: 'kept-000002', me: '7' }])), ref);
  await x.go('/');
  await x.page.waitForTimeout(800);
  await x.go(`/t/${ref}`);
  assert.equal(await x.page.locator('[data-part=outbox] li').count(), 0);
  assert.equal(x.got('Not yours'), 0);
});
