/* global window, addEventListener, dispatchEvent, PageTransitionEvent -- browser code run by page.evaluate */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createAsk } from '../src/ask.js';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { quiet, setup, until } from './helpers.js';

// A release restarts the app while the assistant is still answering the quick chat, or while a
// task page is open. The ask must end in its true outcome and the page must just try again.

test('an ask survives a restart: the new app watches the same run and ends in the task it filed', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const before = createAsk({ db, adapter, baseUrl: 'https://app.test', log: quiet, pollMs: 5 });
  const id = before.start('Get us listed on the Acme Supplies directory');
  await until(() => adapter.runs.length === 1);
  before.stop?.(); // the old process is gone (old code: nothing to stop)

  const after = createAsk({ db, adapter, baseUrl: 'https://app.test', log: quiet, pollMs: 5 });
  t.after(() => after.stop?.());
  assert.equal(after.get(id)?.status, 'running', 'the new app must still know the ask');
  assert.equal(after.resume?.(), 1);
  await tasks.create({ brand: 'SC', project: 'Content', title: 'Listing', brief: 'b', start: false });
  adapter.status[adapter.runs[0].id] = { status: 'completed', output: 'SC-1' };
  await until(() => after.get(id)?.status === 'done');
  assert.deepEqual(after.get(id), { status: 'done', ref: 'SC-1', title: 'Listing', answer: null, error: null });
  assert.equal(getTask(db, 'SC-1').request, 'Get us listed on the Acme Supplies directory');
  assert.equal(adapter.runs.length, 1, 'no second intake run');
});

test('a run Hermes no longer knows after the restart is read from its session, not taken as empty', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const before = createAsk({ db, adapter, baseUrl: 'https://app.test', log: quiet, pollMs: 5 });
  const id = before.start('What day is it?');
  await until(() => adapter.runs.length === 1);
  before.stop?.();
  adapter.getRun = async () => {
    throw Object.assign(new Error('not found'), { status: 404 });
  };
  const after = createAsk({ db, adapter, baseUrl: 'https://app.test', log: quiet, pollMs: 5 });
  t.after(() => after.stop?.());
  const { ref } = await tasks.create({ brand: 'SC', title: 'Filed', brief: 'b', start: false });
  adapter.lastMessage = async (sid) => (sid === adapter.runs[0].sessionId ? { role: 'assistant', content: ref } : null);
  after.resume?.();
  await until(() => after.get(id)?.status === 'done');
  assert.equal(after.get(id).ref, ref);
});

test('an ask stopped before its run started is started once, with a key tied to the ask', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const keys = [];
  const startRun = adapter.startRun;
  adapter.startRun = (args) => (keys.push(args.idempotencyKey), startRun(args));
  db.prepare("INSERT INTO asks (id, text, files, started, status, session_id) VALUES ('a1', 'Hello', '[]', ?, 'running', 'api_9')").run(Date.now());
  const ask = createAsk({ db, adapter, baseUrl: 'https://app.test', log: quiet, pollMs: 5 });
  t.after(() => ask.stop());
  ask.resume();
  await until(() => adapter.runs.length === 1);
  assert.equal(adapter.runs[0].sessionId, 'api_9');
  assert.deepEqual(keys, ['ask-a1']);
});

// The real page in a real browser, against the app restarting underneath it.
const CHROME = ['/usr/bin/google-chrome', '/usr/bin/chromium-browser'].find((p) => fs.existsSync(p));

async function browserPage(t) {
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ executablePath: CHROME });
  t.after(() => browser.close());
  const page = await browser.newPage();
  // Collected the way errors.js sees them in production.
  await page.addInitScript(() => {
    window.__rejections = [];
    addEventListener('unhandledrejection', (e) => window.__rejections.push(String(e.reason?.message || e.reason)));
  });
  return page;
}

function serve(app, port = 0) {
  return new Promise((r) => {
    const s = app.listen(port, '127.0.0.1', () => r(s));
  });
}

test('quick chat: a restart while the ask is being filed ends in its task, never in a failure', { skip: !CHROME && 'no Chrome' }, async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const ask1 = createAsk({ db, adapter, tasks, baseUrl: 'https://app.test', log: quiet, pollMs: 20 });
  let server = await serve(createApp({ db, tasks, adapter, ask: ask1, mcpToken: 'secret', log: quiet }));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const page = await browserPage(t);
  // While the app is down the proxy in front of it answers 502, as tailscale serve does.
  let down = false;
  await page.route('**/ask/*', (route) => (down ? route.fulfill({ status: 502, body: 'Bad Gateway' }) : route.continue()));
  await page.goto(base);
  await page.fill('form.ask textarea', 'What day is it?');
  await page.click('form.ask .send');
  await until(() => adapter.runs.length === 1, 5000);

  // Release restart: the old process stops, the new one starts on the same database.
  down = true;
  ask1.stop?.();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  await page.waitForTimeout(3000);
  const ask2 = createAsk({ db, adapter, tasks, baseUrl: 'https://app.test', log: quiet, pollMs: 20 });
  t.after(() => ask2.stop?.());
  server = await serve(createApp({ db, tasks, adapter, ask: ask2, mcpToken: 'secret', log: quiet }), port);
  ask2.resume?.();
  down = false;
  await page.waitForTimeout(2500); // the page polls the new app before the answer is in
  assert.equal(await page.locator('.ask-msg.is-failed').count(), 0, 'the card must not turn failed during the restart');
  assert.equal(await page.locator('.ask-msg.is-task a[data-task="ASK-1"]').count(), 1, 'its link is there all along');
  adapter.status[adapter.runs[0].id] = { status: 'completed', output: (await tasks.create({ brand: 'SC', title: 'What day it is', brief: 'b', start: false, ask: db.prepare('SELECT id FROM asks').get().id })).ref };
  await page.waitForSelector('.ask-msg.is-task a[data-task="SC-1"]', { timeout: 15000 });
  assert.deepEqual(await page.evaluate(() => window.__rejections), []);
});

test('task page: a refresh that cannot reach the server is no unhandled error; the page tries again', { skip: !CHROME && 'no Chrome' }, async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const server = await serve(createApp({ db, tasks, adapter, mcpToken: 'secret', log: quiet }));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  await tasks.create({ brand: 'SC', project: 'Content', title: 'TEST refresh', brief: 'b', start: false });
  const page = await browserPage(t);
  await page.goto(`http://127.0.0.1:${server.address().port}/t/SC-1`);
  await page.waitForSelector('[data-task-root]');
  let partials = 0;
  let blocked = true;
  await page.route('**/partial', (route) => (partials++, blocked ? route.abort('internetdisconnected') : route.continue()));
  // Coming back to the app, the live stream reconnecting: each asks for a refresh.
  await page.evaluate(() => dispatchEvent(new PageTransitionEvent('pageshow')));
  await page.waitForTimeout(800);
  assert.ok(partials >= 1, 'the refresh was attempted');
  assert.deepEqual(await page.evaluate(() => window.__rejections), []);
  // Back online: the next refresh works as normal.
  blocked = false;
  await page.evaluate(() => dispatchEvent(new PageTransitionEvent('pageshow')));
  await page.waitForTimeout(800);
  assert.ok(partials >= 2);
  assert.deepEqual(await page.evaluate(() => window.__rejections), []);
});
