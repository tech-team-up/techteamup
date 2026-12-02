/* global window, document */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { sanitise } from '../src/usage.js';
import { usageBadge } from '../src/views.js';

// The sidebar usage figure was open when a refresh came back with
// no reading (the server then sends the empty hidden placeholder, which has no summary).
// swap() opened the placeholder to keep the detail open, its toggle fired, and the handler
// measured a summary that wasn't there: "Cannot read properties of null (reading
// 'getBoundingClientRect')". An open figure must survive any refresh without a page error.
const pub = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const READING = sanitise({
  ok: true,
  active: { name: 'Claude (alex@example.com)', provider: 'anthropic', model: 'claude-opus-5-5', route: 'primary' },
  windows: [
    { label: 'Session', remaining: 79, resets_at: '2026-10-23T16:50:00Z', scope: 'account', applies: true },
    { label: 'Weekly', remaining: 38, resets_at: '2026-10-27T10:00:00Z', scope: 'account', applies: true },
  ],
});

test('usage figure: an open sidebar detail survives a refresh with no reading, without a page error', { timeout: 60000 }, async (t) => {
  const real = usageBadge(READING);
  assert.match(real, /<summary/, 'fixture renders a real badge');
  let next = usageBadge(null); // what /api/usage sends when the reading is unavailable
  const page = `<!doctype html><html><body><aside><div class="side-foot">${real}</div></aside>
<script type="module">import { initFloats } from '/static/float.js'; import { initUsage, refreshUsage } from '/static/usage.js'; window.refreshUsage = refreshUsage; initFloats(); initUsage();</script></body></html>`;
  const srv = http.createServer((req, res) => {
    if (req.url === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(page); }
    if (req.url.startsWith('/api/usage')) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ html: next })); }
    const m = req.url.match(/^\/static\/([\w.-]+\.js)/);
    if (m && fs.existsSync(path.join(pub, m[1]))) { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(fs.readFileSync(path.join(pub, m[1]))); }
    res.writeHead(404); res.end();
  }).listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const tab = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  tab.on('pageerror', (e) => errors.push(String(e.message)));
  next = real; // the load-time refresh keeps the real figure
  await tab.goto(`http://127.0.0.1:${srv.address().port}/`);
  await tab.waitForFunction(() => typeof window.refreshUsage === 'function');

  // Open the figure: the handler pins the detail above it.
  await tab.click('.side-foot details.usage summary');
  await tab.waitForFunction(() => document.querySelector('.side-foot .usage-pop')?.matches(':popover-open'));
  assert.equal(await tab.evaluate(() => document.querySelector('.side-foot details.usage').open), true);

  // The reading goes away while it is open.
  next = usageBadge(null);
  await tab.evaluate(() => window.refreshUsage());
  await tab.waitForTimeout(300); // toggle events are queued
  assert.deepEqual(errors, [], 'no page error when the open figure is replaced by the empty placeholder');
  const gone = await tab.evaluate(() => { const d = document.querySelector('.side-foot [data-usage]'); return { hidden: d.hidden, open: d.open }; });
  assert.deepEqual(gone, { hidden: true, open: false }, 'the empty placeholder stays closed and hidden');

  // The reading comes back: the figure shows again and opens and pins normally.
  next = real;
  await tab.evaluate(() => window.refreshUsage());
  await tab.click('.side-foot details.usage summary');
  await tab.waitForFunction(() => document.querySelector('.side-foot .usage-pop')?.matches(':popover-open'));
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ proof: 'open usage figure replaced by empty placeholder without error', errors }));
});
