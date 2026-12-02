/* global self, PushEvent, ExtendableEvent */
// Buttons on the phone notification. The real service worker, in Chrome: a push for a task ready for review
// shows Approve / Snooze until tomorrow; pressing Approve approves it without opening a page, pressing Snooze on a
// question snoozes it; anything that can't be done (here: approving a task that isn't in review) opens the task.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import Database from 'better-sqlite3';
import { chromium } from 'playwright-core';
// waits for an async condition (helpers' until is for synchronous ones)
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await new Promise((r) => setTimeout(r, 50)); } throw new Error('condition not met in time'); };

test('notification buttons work through the real service worker', { timeout: 120000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notif-actions-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stub = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); }).listen(0, '127.0.0.1');
  await once(stub, 'listening');
  t.after(() => { stub.closeAllConnections(); stub.close(); });
  const dbPath = path.join(dir, 'app.db');
  const child = fork(new URL('./fixtures/later-app.js', import.meta.url), [], { env: { ...process.env, TEST_DB: dbPath, TEST_PORT: '0', TEST_HERMES: `http://127.0.0.1:${stub.address().port}` }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const port = (await once(child, 'message'))[0].port;
  t.after(async () => { child.kill('SIGKILL'); await once(child, 'exit'); });
  const db = new Database(dbPath);
  t.after(() => db.close());
  const brand = db.prepare('SELECT id FROM brands LIMIT 1').get().id;
  const add = (ref, status) => db.prepare("INSERT INTO tasks (ref, brand_id, title, brief, status, summary, needs, created_at, updated_at) VALUES (?, ?, ?, 'b', ?, 's', 'n', ?, ?)").run(ref, brand, `Task ${ref}`, status, Date.now(), Date.now());
  add('NA-1', 'review');
  add('NA-2', 'needs_you');
  add('NA-3', 'working');
  const task = (ref) => db.prepare('SELECT status, snoozed_until FROM tasks WHERE ref = ?').get(ref);

  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const origin = `http://127.0.0.1:${port}`;
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await context.grantPermissions(['notifications'], { origin });
  const page = await context.newPage();
  await page.goto(origin);
  await page.evaluate(() => navigator.serviceWorker.ready);
  const sw = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker'));
  // the app closed on the phone: an open page tidies the tray itself (sync), which isn't what this checks
  await page.goto('about:blank');

  // the push handler draws the buttons the server sent (Chrome on a server keeps no notifications in a tray, so what
  // each was shown with is recorded as it is shown)
  await sw.evaluate(() => {
    self.__shown = {};
    const show = self.registration.showNotification.bind(self.registration);
    self.registration.showNotification = (title, opts) => show(title, opts).then(async () => {
      self.__shown[opts.tag] = { title, actions: (opts.actions || []).map((a) => a.action), url: opts.data?.url };
    });
  });
  const push = (payload) => sw.evaluate((p) => self.dispatchEvent(new PushEvent('push', { data: JSON.stringify(p) })), payload);
  const shown = (tag) => sw.evaluate((tg) => (self.__shown[tg] ? { title: self.__shown[tg].title, actions: self.__shown[tg].actions, url: self.__shown[tg].url } : null), tag);
  await push({ title: 'Task NA-1', body: 'Ready for review: s', url: '/t/NA-1', tag: 'NA-1', actions: [{ action: 'approve', title: 'Approve' }, { action: 'snooze', title: 'Snooze until tomorrow' }] });
  await push({ title: 'Task NA-2', body: 'n', url: '/t/NA-2', tag: 'NA-2', actions: [{ action: 'snooze', title: 'Snooze until tomorrow' }] });
  await push({ title: 'Task NA-3', body: 'x', url: '/t/NA-3', tag: 'NA-3', actions: [{ action: 'approve', title: 'Approve' }] });
  await until(async () => !!(await shown('NA-3')) && !!(await shown('NA-1')) && !!(await shown('NA-2')), 30000);
  assert.deepEqual(await shown('NA-1'), { title: 'Task NA-1', actions: ['approve', 'snooze'], url: '/t/NA-1' });
  assert.deepEqual(await shown('NA-2'), { title: 'Task NA-2', actions: ['snooze'], url: '/t/NA-2' });

  // a press, as Chrome delivers it to the worker's notificationclick handler (the notification: its tag and data)
  const press = (tag, action) => sw.evaluate(({ tg, act }) => {
    const e = new ExtendableEvent('notificationclick');
    Object.defineProperty(e, 'action', { value: act });
    Object.defineProperty(e, 'notification', { value: { tag: tg, data: { url: self.__shown[tg].url }, close() {} } });
    Object.defineProperty(e, 'waitUntil', { value: () => {} }); // a script-made event can't be held open; the request still goes
    self.dispatchEvent(e);
  }, { tg: tag, act: action });
  const pagesBefore = context.pages().length;

  await press('NA-1', 'approve');
  await until(() => task('NA-1').status === 'done', 5000);
  await press('NA-2', 'snooze');
  await until(() => !!task('NA-2').snoozed_until, 5000);
  assert.equal(task('NA-2').status, 'needs_you');
  assert.equal(context.pages().length, pagesBefore, 'no page opened for buttons that worked');

  // a button that can't be done opens the task instead (a script-made press may not open a window itself, so the
  // window it asks for is recorded)
  await sw.evaluate(() => { self.__opened = []; self.clients.openWindow = async (u) => { self.__opened.push(u); return null; }; });
  await press('NA-3', 'approve');
  await until(() => sw.evaluate(() => self.__opened.join(',')).then((o) => o === '/t/NA-3'), 5000);
  assert.equal(task('NA-3').status, 'working');
});
