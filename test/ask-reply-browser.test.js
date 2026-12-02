/* global document, innerWidth */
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
import { until } from './helpers.js';

// Replying to a straight answer in the Ask box, through the real page and server.
// The stand-in Hermes answers by what it is sent and, for real work, files the task through the
// app's own task_create tool with the ask id its instructions give (as the live intake does).
test('Ask reply in the browser: reply under the answer, same conversation, and a task holding the exchange', { timeout: 90000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-reply-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const shots = process.env.SHOTS_DIR || '';
  const runs = new Map(); // idempotency key -> run
  const out = new Map(); // run id -> output
  let appPort = 0;
  const stub = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const reply = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    if (req.method === 'POST' && req.url === '/api/sessions') return reply(201, { session: body });
    if (req.url.startsWith('/api/sessions/')) return reply(200, { session: {} });
    if (req.method === 'POST' && req.url === '/v1/runs') {
      const key = req.headers['idempotency-key'];
      if (runs.has(key)) return reply(200, { run_id: runs.get(key).id });
      const run = { id: `run-${runs.size + 1}`, ...body };
      runs.set(key, run);
      const input = String(body.input);
      if (/TEST first/.test(input)) out.set(run.id, 'ANSWER one: four of five are live.\nAppSumo waits on Twilio.');
      else if (/TEST quick/.test(input)) out.set(run.id, 'ANSWER two: the WDC PayPal account.');
      else if (/TEST make it a task/.test(input)) {
        const askId = body.instructions.match(/ask="([^"]+)"/)[1];
        const r = await fetch(`http://127.0.0.1:${appPort}/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer test' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'task_create', arguments: { brand: 'SYS', title: /task 2/.test(input) ? 'Second task' : 'Reply to Twilio support', brief: 'Draft the Twilio reply for approval.', request: input, ask: askId, start: false } } }),
        });
        const d = await r.json();
        out.set(run.id, JSON.parse(d.result.content[0].text).ref);
      } else out.set(run.id, 'ANSWER other');
      return reply(200, { run_id: run.id });
    }
    if (req.url.startsWith('/v1/runs/')) {
      const id = decodeURIComponent(req.url.split('/')[3]);
      return reply(200, out.has(id) ? { status: 'completed', output: out.get(id) } : { status: 'running' });
    }
    return reply(404, {});
  }).listen(0, '127.0.0.1');
  await once(stub, 'listening');
  t.after(() => { stub.closeAllConnections(); stub.close(); });
  const dbPath = path.join(dir, 'app.db');
  const child = fork(new URL('./fixtures/ask-outage-app.js', import.meta.url), [], { env: { ...process.env, TEST_DB: dbPath, TEST_PORT: '0', TEST_HERMES: `http://127.0.0.1:${stub.address().port}` }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  t.after(() => child.kill('SIGKILL'));
  appPort = (await once(child, 'message'))[0].port;
  const db = new Database(dbPath);
  t.after(() => db.close());
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const posts = [];
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().endsWith('/ask')) posts.push(JSON.parse(r.postData())); });
  await page.goto(`http://127.0.0.1:${appPort}`);
  const send = async (text) => {
    await page.fill('form.ask textarea', text);
    await page.click('form.ask .send');
  };

  // 1. A straight answer has a Reply button.
  await send('TEST first: how are our affiliate applications going?');
  await page.waitForSelector('.ask-msg.is-answer .ask-reply');
  assert.match(await page.locator('.ask-msg.is-answer').first().innerText(), /ANSWER one/);
  if (shots) await page.screenshot({ path: path.join(shots, '1-answer-with-reply.png') });

  // 2. Reply: the box says what it replies to; the message goes as a reply to that ask.
  await page.click('.ask-msg.is-answer .ask-reply');
  assert.equal(await page.locator('form.ask .ask-to').isVisible(), true);
  assert.match(await page.locator('form.ask .ask-to').innerText(), /Replying to TEST first: how are our affiliate/);
  assert.match(await page.getAttribute('form.ask textarea', 'placeholder'), /^Reply to /);
  assert.equal(await page.evaluate(() => document.activeElement?.matches('form.ask textarea')), true, 'the box is ready to type in');
  await page.fill('form.ask textarea', 'TEST quick: which PayPal account?');
  if (shots) await page.screenshot({ path: path.join(shots, '2-replying.png') });
  await page.click('form.ask .send');
  await page.waitForFunction(() => document.querySelectorAll('.ask-msg.is-answer').length === 2);
  assert.equal(await page.locator('form.ask .ask-to').isVisible(), false, 'reply mode ends once sent');
  const firstId = db.prepare("SELECT id FROM asks WHERE text LIKE 'TEST first%'").get().id;
  assert.equal(posts[1].reply_to, firstId, 'the reply names the answer it replies to');
  assert.equal(posts[0].reply_to, undefined, 'a first ask is not a reply');
  const [r1, r2] = [...runs.values()];
  assert.equal(r2.session_id, r1.session_id, 'the reply runs in the same conversation');
  // Shown as one conversation: the reply straight under the answer, the Reply button on the newest card only.
  const cards = await page.$$eval('.ask-out .ask-msg', (els) => els.map((e) => ({ reply: e.classList.contains('is-reply'), btn: !!e.querySelector('.ask-reply'), text: e.innerText })));
  assert.equal(cards.length, 2);
  assert.deepEqual(cards.map((c) => [c.reply, c.btn]), [[false, false], [true, true]]);
  assert.match(cards[1].text, /TEST quick[\s\S]*ANSWER two/);
  if (shots) await page.screenshot({ path: path.join(shots, '3-reply-answered.png') });

  // 3. Esc or the x leaves reply mode without sending anything.
  await page.click('.ask-msg.is-reply .ask-reply');
  await page.press('form.ask textarea', 'Escape');
  assert.equal(await page.locator('form.ask .ask-to').isVisible(), false);

  // 4. A reply that is real work becomes a task; the whole conversation goes into it.
  await page.click('.ask-msg.is-reply .ask-reply');
  await send('TEST make it a task');
  await until(() => db.prepare("SELECT 1 FROM tasks WHERE title = 'Reply to Twilio support'").get(), 20000);
  // The earlier cards go (the task holds them). The task isn't in the tab on show, so the last card
  // links to it (on the Working tab it would fly into its row and open).
  await page.waitForFunction(() => {
    const left = [...document.querySelectorAll('.ask-out .ask-msg')];
    return left.length === 1 && /Now a task: Reply to Twilio support/.test(left[0].innerText) && !left[0].querySelector('.ask-reply');
  }, null, { timeout: 15000 });
  const task = db.prepare("SELECT * FROM tasks WHERE title = 'Reply to Twilio support'").get();
  await page.click('.ask-out .ask-msg a[data-task]');
  const thread = JSON.parse(task.request_thread);
  assert.deepEqual(thread.map((m) => m.who), ['owner', 'assistant', 'owner', 'assistant']);
  assert.match(thread[1].text, /ANSWER one/);
  assert.match(task.brief, /word for word[\s\S]*TEST first[\s\S]*ANSWER one[\s\S]*TEST quick[\s\S]*ANSWER two[\s\S]*TEST make it a task/);
  // The task opens (pane on a computer) with the exchange above the reply.
  await page.waitForSelector(`#detail [data-task-root][data-ref="${task.ref}"] ol.thread[data-part="thread"]`, { timeout: 15000 });
  const shown = await page.locator(`#detail [data-task-root][data-ref="${task.ref}"] ol.thread[data-part="thread"]`).innerText();
  const at = ['In the Ask box', 'TEST first', 'ANSWER one', 'TEST quick', 'ANSWER two', 'Your reply', 'TEST make it a task'].map((s) => shown.indexOf(s));
  assert.ok(at.every((i, k) => i > -1 && (k === 0 || i > at[k - 1])), `task shows the exchange in order: ${JSON.stringify(at)}`);
  if (shots) await page.screenshot({ path: path.join(shots, '4-task-with-exchange.png') });

  // 5. The x on a conversation closes all of it.
  await page.goto(`http://127.0.0.1:${appPort}`);
  await send('TEST first: again');
  await page.waitForSelector('.ask-msg.is-answer .ask-reply');
  await page.click('.ask-msg.is-answer .ask-reply');
  await send('TEST quick: again');
  await page.waitForFunction(() => document.querySelectorAll('.ask-msg.is-answer').length === 2);
  assert.equal(await page.locator('.ask-out .ask-msg.is-reply .ask-close').isVisible(), false, 'one X per conversation');
  await page.click('.ask-out .ask-msg:first-child .ask-close');
  await page.waitForFunction(() => !document.querySelector('.ask-out .ask-msg'));

  // 5b. On the tab where the new task shows, the whole conversation flies into its row and it opens.
  await page.click('.tabs a[data-tab="working"]');
  await page.waitForSelector('.tabs a[data-tab="working"][aria-selected="true"]');
  await send('TEST first: on Working');
  await page.waitForSelector('.ask-msg.is-answer .ask-reply');
  await page.click('.ask-msg.is-answer .ask-reply');
  await send('TEST make it a task 2');
  await page.waitForFunction(() => !document.querySelector('.ask-out .ask-msg'), null, { timeout: 20000 });
  const second = db.prepare("SELECT * FROM tasks WHERE title = 'Second task'").get();
  await page.waitForSelector(`#detail [data-task-root][data-ref="${second.ref}"] ol.thread[data-part="thread"]`, { timeout: 15000 });
  assert.match(await page.locator(`#detail [data-task-root][data-ref="${second.ref}"] ol.thread[data-part="thread"]`).innerText(), /In the Ask box[\s\S]*TEST first: on Working[\s\S]*ANSWER one[\s\S]*Your reply[\s\S]*TEST make it a task 2/);

  // 6. Phone width: the Reply button and the reply bar fit.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`http://127.0.0.1:${appPort}`);
  await send('TEST first: phone');
  await page.waitForSelector('.ask-msg.is-answer .ask-reply');
  await page.click('.ask-msg.is-answer .ask-reply');
  const fit = await page.evaluate(() => {
    const bar = document.querySelector('form.ask .ask-to').getBoundingClientRect();
    const form = document.querySelector('form.ask').getBoundingClientRect();
    return { inside: bar.left >= form.left - 1 && bar.right <= form.right + 1, wide: document.documentElement.scrollWidth <= innerWidth };
  });
  assert.deepEqual(fit, { inside: true, wide: true });
  if (shots) await page.screenshot({ path: path.join(shots, '5-phone-replying.png') });
  console.log(JSON.stringify({ proof: 'ask reply end to end', task: task.ref, thread: thread.length, runs: runs.size }));
});
