/* global document, window */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

// On an Android phone a poll that was in flight when the
// screen went off or the app went to the background fails when the page comes back ('GET
// /api/tab failed: Failed to fetch', 35s to 5h after it started, far past its 15s abort, which
// can only happen while the page's timers are suspended). By then the page is visible and
// online again and the server is up, so the request reporter in public/errors.js logged it as a
// fault in the app. A request that fails after the page was frozen, hidden or had its timers
// stalled while it was in flight is not a fault; one that fails while the page stayed awake and
// visible still is.
const pub = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

test('request reporter: a request that fails after the page was frozen, hidden or asleep is not reported; one that fails awake still is', { timeout: 120000 }, async (t) => {
  const reports = [];
  const stalled = new Map(); // name -> socket of a request held open until the test fails it
  const dead = new Set();
  const page = '<!doctype html><html><head><script src="/static/errors.js"></script></head><body>test</body></html>';
  const srv = http.createServer((req, res) => {
    if (req.url === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(page); }
    if (req.url === '/healthz') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"ok":true,"up":999}'); }
    const s = req.url.match(/^\/api\/stall\/(\w+)/);
    // Never answered until the test fails it. Chrome retries a GET once when a kept-alive
    // connection drops, so a request already failed is refused again rather than held.
    if (s) { if (dead.has(s[1])) return req.socket.destroy(); stalled.set(s[1], req.socket); return; }
    if (req.url === '/api/errors') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => { try { reports.push(...JSON.parse(body)); } catch { /* */ } res.writeHead(204); res.end(); });
      return;
    }
    const m = req.url.match(/^\/static\/([\w.-]+\.m?js)/);
    if (m && fs.existsSync(path.join(pub, m[1]))) { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(fs.readFileSync(path.join(pub, m[1]))); }
    res.writeHead(404); res.end();
  }).listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(() => { srv.closeAllConnections(); srv.close(); });

  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const tab = await browser.newPage();
  await tab.goto(`http://127.0.0.1:${srv.address().port}/`);

  const start = async (name) => {
    await tab.evaluate((n) => { window.__done = window.__done || {}; fetch('/api/stall/' + n).catch((e) => { window.__done[n] = e.name; }); }, name);
    for (let i = 0; i < 100 && !stalled.has(name); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(stalled.has(name), `request ${name} reached the server`);
  };
  const fail = async (name) => {
    dead.add(name);
    stalled.get(name).destroy(); // the browser fails the request with TypeError: Failed to fetch
    await tab.waitForFunction((n) => window.__done && window.__done[n], name, { timeout: 10000 });
    assert.equal(await tab.evaluate((n) => window.__done[n], name), 'TypeError', `${name} failed as the phone did`);
  };
  const reported = () => reports.filter((r) => r.kind === 'fetch').map((r) => r.message);

  // 1. Frozen and resumed (Android with the screen off): Chrome fires freeze, then resume, then the request fails.
  await start('events');
  await tab.evaluate(() => { document.dispatchEvent(new Event('freeze')); document.dispatchEvent(new Event('resume')); });
  await fail('events');

  // 2. Hidden and back to visible while the request was in flight (app switched away and back).
  await start('hidden');
  await tab.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    delete document.visibilityState; // back to the browser's own: visible
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await fail('hidden');

  // 3. Timers stalled with no event at all (some Android builds suspend a page without firing
  //    freeze): the page's own timers stop for 12s while the request is in flight.
  await start('gap');
  await tab.evaluate(() => { const until = Date.now() + 12000; while (Date.now() < until) { /* timers cannot run */ } });
  await fail('gap');

  await tab.waitForTimeout(2500); // a failed request is reported 1.5s later, after the health check
  assert.deepEqual(reported(), [], `no request that failed after the page slept is reported (got ${JSON.stringify(reported())})`);

  // Control: the same failure while the page stayed awake and visible is still reported.
  await tab.waitForTimeout(1000);
  await start('awake');
  await tab.waitForTimeout(3000);
  await fail('awake');
  await tab.waitForTimeout(2500);
  assert.deepEqual(reported(), ['GET /api/stall/awake failed: Failed to fetch'], `a real failure is still reported (got ${JSON.stringify(reported())})`);
  console.log(JSON.stringify({ proof: 'slept requests not reported, awake failure reported', reported: reported() }));
});
