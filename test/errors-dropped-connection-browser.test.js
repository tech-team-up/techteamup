/* global window */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

// A phone's connection that drops takes every request in flight with it, all at the same moment, and is
// often back within a second. By the time the server is asked it answers, so each of them used to be logged
// as a fault of its own: three to six entries for one lost signal. Different requests that get no answer at
// the same moment are one dropped connection and are not reported. One failing alone still is, and so is
// anything answered 500, and anything the owner sent, whatever failed beside it.
const pub = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

test('request reporter: requests that fail together are a dropped connection, not faults; a lone one, a 500 and a lost send still are', { timeout: 120000 }, async (t) => {
  const reports = [];
  const stalled = new Map(); // url -> socket of a request held open until the test fails it
  const dead = new Set();
  const page = '<!doctype html><html><head><script src="/static/errors.js"></script></head><body>test</body></html>';
  const srv = http.createServer((req, res) => {
    if (req.url === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(page); }
    if (req.url === '/healthz') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"ok":true,"up":999}'); }
    // Chrome asks once more when a kept-alive connection drops, so one already failed is refused again.
    if (req.url.startsWith('/api/stall/')) { if (dead.has(req.url)) return req.socket.destroy(); stalled.set(req.url, req.socket); return; }
    if (req.url.startsWith('/api/broken/')) { res.writeHead(500); return res.end(); }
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

  // Requests in flight together, then all failed at once with their connections, as the phone's were.
  const drop = async (...reqs) => {
    const urls = reqs.map((r) => `/api/stall/${r.replace(/^POST /, '')}`);
    await tab.evaluate((list) => {
      window.__done = {};
      for (const [url, method] of list) fetch(url, { method }).catch((e) => { window.__done[url] = e.name; });
    }, urls.map((u, i) => [u, reqs[i].startsWith('POST ') ? 'POST' : 'GET']));
    for (let i = 0; i < 200 && !urls.every((u) => stalled.has(u)); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(urls.every((u) => stalled.has(u)), `${reqs.join(', ')} reached the server`);
    urls.forEach((u) => dead.add(u));
    urls.forEach((u) => stalled.get(u).destroy());
    await tab.waitForFunction((list) => list.every((u) => window.__done[u] === 'TypeError'), urls, { timeout: 10000 });
  };
  // What was reported since the last look, once the 1.5s wait and the health check are over.
  const said = async () => {
    await tab.waitForTimeout(3000);
    return reports.splice(0).filter((r) => r.kind === 'fetch').map((r) => r.message).sort();
  };

  await drop('tab', 'usage', 'later');
  assert.deepEqual(await said(), [], 'one dropped connection is not a fault in each request it took');

  // The page asks again before the connection is properly back: still the same drop.
  await drop('straggler');
  assert.deepEqual(await said(), [], 'a request lost just after the drop belongs to it');

  await drop('list', 'POST message', 'open');
  assert.deepEqual(await said(), ['POST /api/stall/message failed: Failed to fetch'], 'what the owner sent is reported whatever failed beside it');

  await tab.waitForTimeout(11000); // well clear of the last drop
  await drop('alone');
  assert.deepEqual(await said(), ['GET /api/stall/alone failed: Failed to fetch'], 'a request that fails by itself is reported');

  await drop('meta?ids=1', 'meta?ids=2');
  assert.deepEqual(await said(), ['GET /api/stall/meta failed: Failed to fetch'], 'one route failing twice at once is that route, not the connection');

  await tab.evaluate(() => Promise.all([fetch('/api/broken/a'), fetch('/api/broken/b')]).then(() => null));
  assert.deepEqual(await said(), ['GET /api/broken/a answered 500', 'GET /api/broken/b answered 500'], 'answers of 500 are reported, together or not');
});
