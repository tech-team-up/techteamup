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
import { until, tick } from './helpers.js';

test('Ask box browser: HTTP 502 recovery, process death, ambiguous create, cancellation and real errors', { timeout: 60000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-outage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let mode = 'down'; const sessions = new Map(); const runs = new Map(); const attempts = [];
  const stub = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    attempts.push({ path: req.url, method: req.method, body });
    const reply = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    if (req.method === 'POST' && req.url === '/api/sessions') {
      if (mode === 'down') return reply(502, {});
      if (mode === 'bad') return reply(400, { error: 'permanent invalid request' });
      if (sessions.has(body.id)) return reply(409, { error: 'session exists' });
      sessions.set(body.id, body);
      if (mode === 'ambiguous') { mode = 'down'; req.socket.destroy(); return; }
      return reply(201, { session: body });
    }
    if (req.url.startsWith('/api/sessions/')) {
      const id = decodeURIComponent(req.url.split('/').at(-1));
      return reply(sessions.has(id) ? 200 : 404, { session: sessions.get(id) });
    }
    if (req.method === 'POST' && req.url === '/v1/runs') {
      if (mode === 'start-down') return reply(502, {});
      const key = req.headers['idempotency-key'];
      if (!runs.has(key)) runs.set(key, { id: `run-${runs.size}`, ...body });
      return reply(200, { run_id: runs.get(key).id });
    }
    if (req.url.startsWith('/v1/runs/')) return reply(200, { status: 'completed', output: 'RECOVERED exact answer' });
    return reply(404, {});
  }).listen(0, '127.0.0.1');
  await once(stub, 'listening'); t.after(() => { stub.closeAllConnections(); stub.close(); });
  const dbPath = path.join(dir, 'app.db'); let port = 0; let child;
  const launch = async () => {
    child = fork(new URL('./fixtures/ask-outage-app.js', import.meta.url), [], { env: { ...process.env, TEST_DB: dbPath, TEST_PORT: String(port), TEST_HERMES: `http://127.0.0.1:${stub.address().port}` }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const [m] = await once(child, 'message'); port = m.port;
  };
  const kill = async () => { const p = child; child = null; p.kill('SIGKILL'); await once(p, 'exit'); };
  t.after(async () => { if (child) await kill(); });
  await launch();
  const db = new Database(dbPath); t.after(() => db.close());
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' }); t.after(() => browser.close());
  const page = await browser.newPage(); await page.goto(`http://127.0.0.1:${port}`);
  const submit = async (text) => {
    await page.fill('form.ask textarea', text);
    const response = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/ask'));
    await page.click('form.ask .send');
    return (await (await response).json()).id;
  };
  // The asks' own runs and sessions (each task then has its own).
  const asked = () => [...runs.keys()].filter((k) => k.startsWith('ask-')).length;
  const talks = () => [...sessions.keys()].filter((k) => k.startsWith('ttu-ask-')).length;
  const row = (id) => db.prepare('SELECT * FROM asks WHERE id = ?').get(id);
  const text = 'TEST recovery\nOwner text must remain exact.';
  const id = await submit(text);
  await until(() => attempts.some((a) => a.path === '/api/sessions'));
  await tick(100);
  assert.equal(row(id).status, 'running', '502 must not permanently fail the real Ask form');
  assert.equal(await page.locator('.ask-msg.is-failed').count(), 0);
  await kill(); mode = 'up'; await launch();
  await until(() => row(id).status === 'done', 5000);
  await page.waitForSelector('.ask-msg.is-task a[data-task="SYS-1"]', { timeout: 15000 });
  assert.equal(row(id).text, text); assert.equal(asked(), 1); assert.equal([...runs.values()][0].input, text);
  assert.equal(talks(), 1);

  mode = 'ambiguous'; const uncertain = await submit('TEST ambiguous create');
  await until(() => mode === 'down'); await tick(50);
  assert.equal(row(uncertain).status, 'running');
  const size = talks(); await kill(); mode = 'up'; await launch();
  await until(() => row(uncertain).status === 'done', 5000);
  assert.equal(talks(), size); assert.equal(asked(), 2);

  mode = 'down'; const cancel = await submit('TEST cancel outage');
  await tick(100);
  const card = page.locator('.ask-msg').filter({ hasText: 'TEST cancel outage' });
  await card.locator('.ask-cancel').click();
  await until(() => row(cancel).status === 'cancelled');
  mode = 'up'; await kill(); await launch(); await tick(100);
  assert.equal(asked(), 2); assert.equal(row(cancel).status, 'cancelled');

  mode = 'start-down'; const start = await submit('TEST start outage'); await tick(500);
  assert.equal(row(start).status, 'running'); mode = 'up';
  await until(() => row(start).status === 'done', 5000); assert.equal(asked(), 3);
  mode = 'bad'; const bad = await submit('TEST permanent refusal');
  await until(() => row(bad).status === 'done');
  assert.equal(db.prepare('SELECT request FROM tasks WHERE ref = ?').get(row(bad).ref).request, 'TEST permanent refusal', 'refused for good: the words are a task all the same');
  assert.equal(asked(), 3);
  console.log(JSON.stringify({ proof: 'real form + HTTP stub + SIGKILL restart', asks: 5, completed: 3, cancelled: 1, refusedButKept: 1, sessions: talks(), uniqueRuns: asked() }));
});
