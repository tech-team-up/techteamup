/* global document, getComputedStyle */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createAuth, setOwner } from '../src/auth.js';
import { createApp } from '../src/server.js';
import { pageReady, quiet, setup } from './helpers.js';

// The app opens dark, whatever the device is set to, until someone picks Light or Match my device.
test('dark by default; Light and Match my device are kept and followed', { timeout: 120_000 }, async (t) => {
  const { db, tasks, adapter } = setup();
  await setOwner(db, 'owner@example.test', 'correct horse battery staple');
  const app = createApp({ db, tasks, adapter, auth: createAuth({ db, log: quiet, delayMs: 1 }), mcpToken: 'k', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', timeout: 30_000 });
  t.after(async () => {
    await browser.close();
    tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const page = await (await browser.newContext({ colorScheme: 'light', serviceWorkers: 'block' })).newPage();
  const look = () => page.evaluate(() => ({ scheme: getComputedStyle(document.documentElement).colorScheme, bar: document.querySelector('meta[name="theme-color"]')?.content }));
  const DARK = { scheme: 'dark', bar: '#0e0f10' };
  const LIGHT = { scheme: 'light', bar: '#ffffff' };

  await page.goto(`${base}/login`);
  assert.equal((await look()).scheme, 'dark', 'the sign-in page, on a light device');
  await page.fill('[name=email]', 'owner@example.test');
  await page.fill('[name=password]', 'correct horse battery staple');
  await Promise.all([page.waitForURL(`${base}/`), page.press('[name=password]', 'Enter')]);
  await page.goto(`${base}/settings`);
  await pageReady(page);
  assert.deepEqual(await look(), DARK);
  assert.equal(await page.locator('input[data-theme-set]:checked').inputValue(), 'dark');

  const pick = async (k) => {
    await page.locator(`input[data-theme-set="${k}"]`).check();
    const now = await look();
    await page.reload();
    await pageReady(page);
    assert.deepEqual(await look(), now, `${k} is kept`);
    assert.equal(await page.locator('input[data-theme-set]:checked').inputValue(), k);
    return now;
  };
  assert.deepEqual(await pick('light'), LIGHT);
  await page.emulateMedia({ colorScheme: 'dark' });
  assert.deepEqual(await look(), LIGHT, 'Light stays light on a dark device');
  assert.deepEqual(await pick('system'), DARK);
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForFunction(() => document.querySelector('meta[name="theme-color"]').content === '#ffffff');
  assert.deepEqual(await look(), LIGHT, 'Match my device follows it as it changes');
  assert.deepEqual(await pick('dark'), DARK);
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  assert.deepEqual(await look(), DARK, 'nothing chosen');
});
