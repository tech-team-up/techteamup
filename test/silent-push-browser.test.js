/* global self, PushEvent */
// Chrome shows its own "This site has been updated in the background" notice when a push leaves
// the site with no notification on screen. The real service worker, in Chrome: a clear-up push never
// closes the last notification showing, an alert closes the stale ones once it is up, and every alert
// is shown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { chromium } from 'playwright-core';

test('no push from the app leaves the phone with nothing showing', { timeout: 120000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silent-push-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stub = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); }).listen(0, '127.0.0.1');
  await once(stub, 'listening');
  t.after(() => { stub.closeAllConnections(); stub.close(); });
  const child = fork(new URL('./fixtures/later-app.js', import.meta.url), [], { env: { ...process.env, TEST_DB: path.join(dir, 'app.db'), TEST_PORT: '0', TEST_HERMES: `http://127.0.0.1:${stub.address().port}` }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const port = (await once(child, 'message'))[0].port;
  t.after(async () => { child.kill('SIGKILL'); await once(child, 'exit'); });

  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const origin = `http://127.0.0.1:${port}`;
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await context.grantPermissions(['notifications'], { origin });
  const page = await context.newPage();
  await page.goto(origin);
  await page.evaluate(() => navigator.serviceWorker.ready);
  const sw = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker'));
  await page.goto('about:blank'); // the app closed on the phone

  // Chrome on a server keeps no tray, so the worker gets one that behaves like the phone's: shown by tag
  // (same tag replaces), listed by getNotifications, gone on close. Chrome's own notice can be in it too.
  await sw.evaluate(() => {
    self.__tray = new Map();
    const make = (tag) => ({ tag, close: () => self.__tray.delete(tag) });
    self.registration.showNotification = async (title, opts = {}) => { self.__tray.set(opts.tag || title, make(opts.tag || title)); };
    self.registration.getNotifications = async () => [...self.__tray.values()];
    self.__chromeNotice = () => self.__tray.set('user_visible_auto_notification', make('user_visible_auto_notification'));
  });
  const push = (p) => sw.evaluate(async (data) => {
    const e = new PushEvent('push', { data: JSON.stringify(data) });
    const held = [];
    Object.defineProperty(e, 'waitUntil', { value: (pr) => held.push(pr) });
    self.dispatchEvent(e);
    await Promise.all(held);
  }, p);
  const tray = () => sw.evaluate(() => [...self.__tray.keys()].sort());
  const alert = (tag, open) => push({ title: `Task ${tag}`, body: 'b', url: `/t/${tag}`, tag, ...(open ? { open } : {}) });

  await alert('A-1', ['A-1']);
  await alert('A-2', ['A-1', 'A-2']);
  assert.deepEqual(await tray(), ['A-1', 'A-2']);

  // One of two handled: it closes, the other stays.
  await push({ type: 'clear', tags: ['A-1'] });
  assert.deepEqual(await tray(), ['A-2']);

  // The app thinks more is showing than is (its view a moment behind): a clear-up for the last one leaves it showing.
  await push({ type: 'clear', tags: ['A-2'] });
  assert.deepEqual(await tray(), ['A-2']);
  await push({ type: 'clear', tags: ['A-2', 'A-1', 'X-9'] });
  assert.deepEqual(await tray(), ['A-2']);

  // Chrome's notice is closed before any of ours, and one of ours is what stays.
  await sw.evaluate(() => self.__chromeNotice());
  await push({ type: 'clear', tags: ['A-2'] });
  assert.deepEqual(await tray(), ['A-2']);

  // The next alert is shown, and once it is up the stale one goes.
  await alert('B-1', ['B-1']);
  assert.deepEqual(await tray(), ['B-1']);

  // An alert from an older server (no `open`) is shown and closes nothing.
  await alert('B-2');
  assert.deepEqual(await tray(), ['B-1', 'B-2']);

  // A push that isn't JSON still shows a notification.
  await sw.evaluate(async () => {
    const e = new PushEvent('push', { data: 'hello' });
    const held = [];
    Object.defineProperty(e, 'waitUntil', { value: (pr) => held.push(pr) });
    self.dispatchEvent(e);
    await Promise.all(held);
  });
  assert.ok((await tray()).includes('TechTeamUp'));
});
