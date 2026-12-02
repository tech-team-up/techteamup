/* global self, ExtendableEvent */
// Tapping a notification on Android. While Chrome is not on screen, Android shows an invisible Chrome screen
// over the home screen until the worker's notificationclick handling is done; every touch on it shows "Processing
// notification". The real service worker, in Chrome: the app's window comes forward before anything that waits on the
// network (moving to the task, the tray report), a window opens at once when none is open, and answering an urgent
// request from the notification ends its handling as soon as the "On it" notice is up, not after it goes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { chromium } from 'playwright-core';

test('a notification tap brings the app forward before any network wait', { timeout: 120000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notif-open-'));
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

  // The phone, as the worker sees it: the network is slow (a page takes 3s to load, the tray report 3s to send), and
  // what the worker does with windows is logged with the time since the tap.
  await sw.evaluate(() => {
    self.__slow = (v) => new Promise((r) => setTimeout(() => r(v), 3000));
    self.__log = [];
    const mark = (what) => self.__log.push([what, Math.round(performance.now() - self.__t0)]);
    self.__mark = mark;
    self.__window = (url) => ({
      url,
      focused: false,
      visibilityState: 'hidden',
      focus() { mark('focus'); return Promise.resolve(this); },
      navigate(u) { mark(`navigate ${u}`); return self.__slow(this).then((w) => { mark('loaded'); return w; }); },
    });
    self.clients.openWindow = (u) => { mark(`open ${u}`); return self.__slow(null); };
    self.registration.showNotification = (title) => { mark(`show ${title}`); return Promise.resolve(); };
    self.fetch = (u) => {
      const p = String(u);
      mark(`fetch ${p}`);
      if (p.includes('/answer')) return Promise.resolve(new Response(JSON.stringify({ doing: 'ringing you now' }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      return self.__slow(new Response('{}', { status: 200 }));
    };
  });

  // A tap, as Chrome delivers it to notificationclick; resolves with the log and how long the handling was held open.
  const tap = (windows, data, action = '') => sw.evaluate(async ({ windows, data, action }) => {
    self.__log = [];
    const list = windows.map((u) => self.__window(new URL(u, self.location.origin).href));
    self.clients.matchAll = () => Promise.resolve(list);
    const e = new ExtendableEvent('notificationclick');
    const held = [];
    Object.defineProperty(e, 'action', { value: action });
    Object.defineProperty(e, 'notification', { value: { tag: data.tag, data, close() {} } });
    Object.defineProperty(e, 'waitUntil', { value: (p) => held.push(p) });
    self.__t0 = performance.now();
    self.dispatchEvent(e);
    await Promise.all(held);
    return { log: self.__log, held: Math.round(performance.now() - self.__t0) };
  }, { windows, data, action });
  const at = (log, what) => log.find(([w]) => w === what)?.[1];

  // The app is open on another page: it comes forward at once, then moves to the task.
  let r = await tap(['/'], { tag: 'SYS-1', url: '/t/SYS-1' });
  assert.equal(r.log[0][0], 'focus', `the window comes forward first: ${JSON.stringify(r.log)}`);
  assert.ok(at(r.log, 'focus') < 500, `forward within half a second, not after the page loads: ${JSON.stringify(r.log)}`);
  assert.ok(r.log.some(([w]) => w === 'navigate /t/SYS-1'), 'then it is moved to the task');

  // Already on that task: just brought forward, no reload.
  r = await tap(['/', '/t/SYS-2'], { tag: 'SYS-2', url: '/t/SYS-2' });
  assert.deepEqual(r.log.filter(([w]) => !w.startsWith('fetch')).map(([w]) => w), ['focus']);

  // The app is not open: a window opens at the task straight away.
  r = await tap([], { tag: 'SYS-3', url: '/t/SYS-3' });
  assert.ok(at(r.log, 'open /t/SYS-3') < 500, `opens at once: ${JSON.stringify(r.log)}`);

  // An urgent request answered from the notification: the handling ends once "On it" shows, not 5 seconds later.
  r = await tap([], { tag: 'urgent-9', url: '/', urgent: { id: '9', options: ['Ring me', 'Not now'] } }, 'u0');
  assert.ok(r.log.some(([w]) => w === 'show On it: ringing you now'), JSON.stringify(r.log));
  assert.ok(r.held < 4000, `held open ${r.held}ms after the answer (the tray report is 3s here; the old 5s wait came on top)`);
  assert.ok(!r.log.some(([w]) => w.startsWith('open') || w === 'focus'), 'an answered request opens nothing');
});
