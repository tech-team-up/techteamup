import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { chromium } from 'playwright-core';

// A phone whose connection stalls leaves a poll hanging until the browser fails it (90s to 17 min
// seen on a real phone). The Ask card must not wait for that: the stalled poll is abandoned and the
// next one picks up the answer within the poll timeout (15s).
test('Ask card: a poll that never answers is abandoned and the next poll shows the answer', { timeout: 90000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poll-timeout-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessions = new Map();
  const stub = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const reply = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    if (req.method === 'POST' && req.url === '/api/sessions') { sessions.set(body.id, body); return reply(201, { session: body }); }
    if (req.url.startsWith('/api/sessions/')) return reply(200, { session: {} });
    if (req.method === 'POST' && req.url === '/v1/runs') return reply(200, { run_id: 'run-1' });
    if (req.url.startsWith('/v1/runs/')) return reply(200, { status: 'completed', output: 'ANSWER after the stall' });
    return reply(404, {});
  }).listen(0, '127.0.0.1');
  await once(stub, 'listening');
  t.after(() => { stub.closeAllConnections(); stub.close(); });
  const child = fork(new URL('./fixtures/ask-outage-app.js', import.meta.url), [], { env: { ...process.env, TEST_DB: path.join(dir, 'app.db'), TEST_PORT: '0', TEST_HERMES: `http://127.0.0.1:${stub.address().port}` }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  t.after(() => child.kill('SIGKILL'));
  const [{ port }] = await once(child, 'message');
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage();

  // The first poll of the ask stalls for good (the connection dropped under it); later polls go through.
  let stalledAt = 0;
  let polls = 0;
  await page.route(/\/ask\/[^/]+$/, (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    polls++;
    if (!stalledAt) { stalledAt = Date.now(); return; } // never answered
    return route.continue();
  });
  await page.goto(`http://127.0.0.1:${port}`);
  await page.fill('form.ask textarea', 'TEST stalled poll');
  await page.click('form.ask .send');
  await page.waitForSelector('.ask-msg.is-answer', { timeout: 30000 });
  const waited = Date.now() - stalledAt;
  assert.ok(stalledAt, 'the first poll was stalled');
  assert.ok(polls >= 2, 'a later poll was made after the stalled one');
  assert.ok(waited < 20000, `answer shown ${waited}ms after the stall (poll timeout 15s)`);
  assert.match(await page.locator('.ask-msg.is-answer').innerText(), /ANSWER after the stall/);
  console.log(JSON.stringify({ proof: 'stalled /ask poll abandoned', answerShownAfterStallMs: waited, polls }));
});

// Every request the page repeats by itself goes through timed() (public/net.js); plain fetch()
// is only for what the owner sends (POST/PUT/DELETE), where abandoning would leave the outcome unknown.
test('page scripts: no read request without a timeout', () => {
  const dir = new URL('../public/', import.meta.url);
  // The service worker, the error reporter's own wrapper, the helper, and the share sender the service
  // worker also runs (it only sends the owner's uploads and messages: PUT and POST, through one wrapper).
  // The phone app's shared bridge is a copy kept identical to the app shell's, so it is left as it is.
  const skip = new Set(['sw.js', 'errors.js', 'net.js', 'shareout.js', 'native-bridge.js']);
  const bare = [];
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.js') && !skip.has(n))) {
    const src = fs.readFileSync(new URL(f, dir), 'utf8');
    for (const m of src.matchAll(/(?<![\w.])fetch\(/g)) {
      const call = src.slice(m.index, m.index + 400);
      // A classic script that can't import timed() gives its read its own timeout.
      if (!/method:\s*'(POST|PUT|DELETE|PATCH)'/.test(call) && !/signal:\s*AbortSignal\.timeout\(/.test(call)) bare.push(`${f}:${src.slice(0, m.index).split('\n').length}`);
    }
  }
  assert.deepEqual(bare, [], 'read requests must use timed() from net.js');
});
