/* global window, document, addEventListener -- browser code run by page.evaluate */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createAsk } from '../src/ask.js';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { quiet, setup, until } from './helpers.js';

// The fake Hermes learns to stop a run the way the real one does: a running run ends cancelled.
function stoppable(adapter) {
  adapter.stopped = [];
  adapter.stopRun = async (id) => {
    adapter.stopped.push(id);
    if (adapter.status[id]?.status === 'running') adapter.status[id] = { status: 'cancelled' };
    return { run_id: id, status: 'stopping' };
  };
  return adapter;
}

const rowOf = (db, id) => db.prepare('SELECT * FROM asks WHERE id = ?').get(id);

test('Ask cancel: the run is stopped, the ask ends cancelled and is never picked up again', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  stoppable(adapter);
  const ask = createAsk({ db, adapter, baseUrl: 'https://app.test', log: quiet, pollMs: 5 });
  t.after(() => ask.stop());

  const id = ask.start('Ah wtf, it was only the Railway key that needed rotating?');
  await until(() => adapter.runs.length === 1 && rowOf(db, id).run_id);
  const out = await ask.cancel(id);
  assert.equal(out.status, 'cancelled');
  assert.deepEqual(adapter.stopped, [adapter.runs[0].id]);
  assert.equal(rowOf(db, id).status, 'cancelled');
  assert.ok(rowOf(db, id).ended_at);

  // Whatever the stopped run says afterwards, the ask stays cancelled.
  adapter.status[adapter.runs[0].id] = { status: 'completed', output: 'Yes.' };
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(ask.get(id).status, 'cancelled');
  assert.equal(ask.get(id).answer, null);

  // A restart does not bring it back.
  const again = createAsk({ db, adapter, baseUrl: 'https://app.test', log: quiet, pollMs: 5 });
  t.after(() => again.stop());
  assert.equal(again.resume(), 0);
  assert.equal(adapter.runs.length, 1);
});

test('Ask cancel: cancelled before its run has started, the run is still stopped', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  stoppable(adapter);
  const start = adapter.startRun.bind(adapter);
  let starting = false;
  adapter.startRun = async (a) => {
    starting = true;
    await new Promise((r) => setTimeout(r, 60));
    return start(a);
  };
  const ask = createAsk({ db, adapter, baseUrl: 'https://app.test', log: quiet, pollMs: 5 });
  t.after(() => ask.stop());

  const id = ask.start('Typo');
  await until(() => starting);
  const out = await ask.cancel(id);
  assert.equal(out.status, 'cancelled');
  assert.equal(adapter.runs.length, 1);
  assert.deepEqual(adapter.stopped, [adapter.runs[0].id]);
});

test('Ask cancel: if the task was already filed, the cancel says which task it is', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  stoppable(adapter);
  const ask = createAsk({ db, adapter, baseUrl: 'https://app.test', log: quiet, pollMs: 5 });
  t.after(() => ask.stop());

  const id = ask.start('Get us listed on the Acme Supplies directory');
  await until(() => adapter.runs.length === 1 && rowOf(db, id).run_id);
  await tasks.create({ brand: 'SC', project: 'Content', title: 'Listing', brief: 'b', start: false });
  adapter.messagesBySession[adapter.runs[0].sessionId] = [
    { role: 'user', content: 'Get us listed on the Acme Supplies directory' },
    { role: 'tool', content: '{"ref":"SC-1","url":"https://app.test/t/SC-1"}' },
  ];
  const out = await ask.cancel(id);
  assert.equal(out.status, 'done');
  assert.equal(out.ref, 'SC-1');
  assert.equal(out.title, 'Listing');
  assert.equal(getTask(db, 'SC-1').request, 'Get us listed on the Acme Supplies directory');
});

test('Ask cancel: an ask that has already ended just reports its outcome', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  stoppable(adapter);
  const ask = createAsk({ db, adapter, baseUrl: 'https://app.test', log: quiet, pollMs: 5 });
  t.after(() => ask.stop());

  const id = ask.start('What day is it?');
  await until(() => adapter.runs.length === 1);
  adapter.status[adapter.runs[0].id] = { status: 'completed', output: (await tasks.create({ brand: 'SC', title: 'Filed', brief: 'b', start: false, ask: id })).ref };
  await until(() => ask.get(id).status === 'done');
  const out = await ask.cancel(id);
  assert.equal(out.status, 'done');
  assert.equal(out.ref, 'SC-1');
  assert.deepEqual(adapter.stopped, []);
  assert.equal(await ask.cancel('no-such-ask'), null);
});

// The real page in a real browser: send, cancel, the words come back, send again.
const CHROME = ['/usr/bin/google-chrome', '/usr/bin/chromium-browser'].find((p) => fs.existsSync(p));

test('quick chat: Cancel withdraws a question in progress and a fresh one can be sent', { skip: !CHROME && 'no Chrome' }, async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  stoppable(adapter);
  const ask = createAsk({ db, adapter, tasks, baseUrl: 'https://app.test', log: quiet, pollMs: 20 });
  t.after(() => ask.stop());
  const server = await new Promise((r) => {
    const s = createApp({ db, tasks, adapter, ask, mcpToken: 'secret', log: quiet }).listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ executablePath: CHROME });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript(() => {
    window.__rejections = [];
    addEventListener('unhandledrejection', (e) => window.__rejections.push(String(e.reason?.message || e.reason)));
  });
  await page.goto(`http://127.0.0.1:${server.address().port}`);

  await page.fill('form.ask textarea', 'Ah wtf, it was only the Railway key?');
  await page.click('form.ask .send');
  await page.waitForSelector('.ask-msg.is-task .ask-cancel');
  await until(() => adapter.runs.length === 1, 5000);
  await page.click('.ask-msg .ask-cancel');

  // The card goes at once and the words are back in the box, ready to fix.
  await page.waitForFunction(() => !document.querySelector('.ask-msg'), null, { timeout: 3000 });
  assert.equal(await page.inputValue('form.ask textarea'), 'Ah wtf, it was only the Railway key?');
  await until(() => adapter.stopped.length === 1, 5000);
  assert.equal(adapter.stopped[0], adapter.runs[0].id);
  assert.equal(db.prepare('SELECT status FROM asks').get().status, 'cancelled');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM tasks').get().n, 0, 'its task goes with it');

  // A reload does not bring the cancelled card back.
  await page.reload();
  await page.waitForTimeout(500);
  assert.equal(await page.locator('.ask-msg').count(), 0);

  // Corrected and sent again: a new ask, filed as normal.
  await page.fill('form.ask textarea', 'Which Railway key needed rotating?');
  await page.click('form.ask .send');
  await until(() => adapter.runs.length === 2, 5000);
  const again = db.prepare("SELECT id FROM asks WHERE status = 'running'").get().id;
  await tasks.create({ brand: 'SC', title: 'Which key was rotated', brief: 'b', start: false, ask: again });
  adapter.status[adapter.runs[1].id] = { status: 'completed', output: 'SC-1' };
  await page.waitForSelector('.ask-msg.is-task a[data-task="SC-1"]', { timeout: 15000 });
  assert.equal(await page.locator('.ask-msg').count(), 1);
  assert.equal(await page.locator('.ask-msg .ask-cancel').count(), 0, 'filed: no longer something to take back');
  assert.deepEqual(await page.evaluate(() => window.__rejections), []);
});

test('quick chat: cancelling after the task was filed shows that task instead of losing it', { skip: !CHROME && 'no Chrome' }, async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  stoppable(adapter);
  const ask = createAsk({ db, adapter, tasks, baseUrl: 'https://app.test', log: quiet, pollMs: 20 });
  t.after(() => ask.stop());
  const server = await new Promise((r) => {
    const s = createApp({ db, tasks, adapter, ask, mcpToken: 'secret', log: quiet }).listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ executablePath: CHROME });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}`);

  await page.fill('form.ask textarea', 'Get us listed on the Acme Supplies directory');
  await page.click('form.ask .send');
  await page.waitForSelector('.ask-msg.is-task .ask-cancel');
  await until(() => adapter.runs.length === 1, 5000);
  // Filed as the owner taps Cancel, before the page has heard.
  await page.route('**/ask/*', (route) => (route.request().method() === 'GET' ? route.abort() : route.continue()));
  await tasks.create({ brand: 'SC', project: 'Content', title: 'Listing', brief: 'b', start: false, ask: db.prepare('SELECT id FROM asks').get().id });
  await page.click('.ask-msg .ask-cancel');
  await page.waitForSelector('.ask-msg.is-late a[data-task="SC-1"]', { timeout: 5000 });
  assert.match(await page.locator('.ask-msg.is-late').innerText(), /Too late to cancel, the work has started/);
});
