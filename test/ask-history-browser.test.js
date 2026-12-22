/* global document, window */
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

// The Ask box is tasks only, through the real page and server: a quick question becomes a task that
// opens, words about an existing task go into it (reopening it), and an answer from before is still
// found by search and opens on the Asks page.
test('Ask box tasks only: a new task, an existing task revived, and old answers found by search', { timeout: 90000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-tasks-only-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const shots = process.env.SHOTS_DIR || '';
  const runs = new Map();
  const out = new Map();
  let appPort = 0;
  const mcp = async (name, args) => {
    const r = await fetch(`http://127.0.0.1:${appPort}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer test' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const d = await r.json();
    return JSON.parse(d.result.content[0].text);
  };
  let existing = null;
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
      const askId = String(body.instructions || '').match(/ask="([^"]+)"/)?.[1];
      if (!askId) out.set(run.id, 'ok'); // a task's own turn (the revived task carrying on)
      else if (/kite/.test(input)) out.set(run.id, (await mcp('task_create', { brand: 'SYS', title: 'Where to buy a big kite', brief: 'Answer where to buy a big kite in town.', request: input, ask: askId, start: false })).ref);
      else {
        await mcp('task_message', { ref: existing, text: input, via: 'Ask box', ask: askId });
        out.set(run.id, existing);
      }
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
  const base = `http://127.0.0.1:${appPort}`;
  const db = new Database(dbPath);
  t.after(() => db.close());
  existing = (await mcp('task_create', { brand: 'SYS', title: 'Banner reprint', brief: 'Reprint the banner.', start: false })).ref;
  db.prepare("UPDATE tasks SET status = 'done' WHERE ref = ?").run(existing);
  // An answer from before the Ask box was tasks only.
  db.prepare("INSERT INTO asks (id, text, files, started, status, session_id, answer, ended_at) VALUES ('old-1', 'Is there a hobby shop in town?', '[]', ?, 'done', 'ttu-ask-old-1', 'Yes, the model shop on Mill Lane.', ?)").run(Date.now() - 86400000, Date.now() - 86400000);

  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const desk = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await desk.goto(base);
  const send = async (page, text) => {
    await page.fill('form.ask textarea', text);
    await page.click('form.ask .send');
  };

  // 1. A quick question is a task: the card goes and the task opens beside the list.
  await send(desk, 'The first shop had no big kite. Where else in town?');
  const kite = await (async () => { let r; await until(() => (r = db.prepare("SELECT ref FROM tasks WHERE title = 'Where to buy a big kite'").get()), 20000); return r.ref; })();
  // It opens beside the list, or (not on the tab on show) its card links to it.
  const opened = (ref) => desk.waitForFunction((r) => document.querySelector(`#detail [data-task-root][data-ref="${r}"]`) || [...document.querySelectorAll('.ask-out .ask-msg a[data-task]')].some((a) => a.dataset.task === r), ref, { timeout: 15000 });
  await opened(kite);
  assert.equal(await desk.locator('.ask-out .ask-msg.is-answer').count(), 0);
  assert.equal(db.prepare("SELECT answer FROM asks WHERE text LIKE 'The first shop%'").get().answer, null, 'no quick answer');

  // 2. Words about an existing, finished task go into it and revive it; the ask opens it.
  await send(desk, 'The banner reprint needs the new logo too');
  await until(() => db.prepare("SELECT 1 FROM asks WHERE text LIKE 'The banner reprint%' AND status = 'done'").get(), 20000);
  assert.equal(db.prepare("SELECT ref FROM asks WHERE text LIKE 'The banner reprint%'").get().ref, existing);
  assert.notEqual(db.prepare('SELECT status FROM tasks WHERE ref = ?').get(existing).status, 'done', 'the finished task is revived');
  await opened(existing);
  assert.equal(await desk.locator('.ask-out .ask-msg.is-answer').count(), 0);
  assert.equal(db.prepare('SELECT count(*) n FROM tasks').get().n, 2, 'no extra task was made');

  // 3. The old answer: search finds it and opens its conversation, on a computer and on a phone.
  let found = null;
  await until(async () => {
    const r = await fetch(`${base}/api/search?q=hobby`).then((x) => x.json());
    found = r.results.find((x) => x.kind === 'ask');
    return !!found;
  }, 20000);
  assert.equal(found.title, 'Is there a hobby shop in town?');
  await desk.goto(`${base}/search?q=hobby`);
  await desk.click('.find-results a.sr.k-ask');
  await desk.waitForURL(/\/asks\/old-1/);
  assert.match(await desk.locator('.asks-page').innerText(), /Is there a hobby shop in town\?[\s\S]*the model shop on Mill Lane/);
  await desk.goto(`${base}/asks?q=${encodeURIComponent('Mill Lane')}`);
  assert.equal(await desk.locator('.ah-item').count(), 1);
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await phone.goto(`${base}/asks/old-1`);
  assert.match(await phone.locator('.asks-page').innerText(), /the model shop on Mill Lane/);
  assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'the page fits a phone');
  if (shots) await phone.screenshot({ path: path.join(shots, 'phone-old-answer.png') });
});
