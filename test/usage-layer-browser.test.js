/* global window, document, getComputedStyle */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { usageBadge } from '../src/views.js';

// The usage detail sat inside the sticky sidebar foot (its own layer at
// z-index 5), so the column resize handle, the Ask box and the Feedback tab were drawn over it
// whatever its own z-index, and 'Mon 16 Nov 14:00' ran 15px past its right edge (a fixed 82px
// column). The detail now opens in the browser's top layer (public/float.js) and its columns
// size to their widest value. Checked by geometry: nothing on the page is the topmost element
// anywhere inside the detail, nothing inside it runs past its edges, no account name wraps on a
// desktop, at the sizes where it went wrong and on a small phone.
const pub = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const NOW = Date.parse('2026-11-09T14:11:00Z');
const acct = (name, left, resets, extra = {}) => ({ account: `Claude - ${name}`, claude: true, next: false, state: null, until: null, session: null, week: { remaining: left, resetsAt: resets }, weekResetsAt: resets, hasWindows: true, error: null, ...extra });
// The shape /api/usage hands the renderer (src/usage.js sanitise output).
const READING = {
  session: null,
  fallback: false,
  note: null,
  retryAt: null,
  skipped: [],
  asOf: '2026-11-09T14:11:00+00:00',
  source: 'rate-limit headers',
  binding: { label: 'Current week', remaining: 47, resetsAt: '2026-11-14T05:00:00+00:00', applies: true, scope: 'account' },
  provider: 'anthropic',
  account: 'Claude - ops@team.example.com',
  model: 'claude-opus-5-5',
  pool: { remaining: 29, read: 5, total: 5 },
  week: { remaining: 47, resetsAt: '2026-11-14T05:00:00+00:00' },
  windows: [{ label: 'Current week', remaining: 47, resetsAt: '2026-11-14T05:00:00+00:00', applies: true, scope: 'account' }],
  accounts: [
    acct('ops@team.example.com', 47, '2026-11-14T05:00:00+00:00', { next: true }),
    acct('ops@sales.example.com', 100, '2026-11-16T14:00:00+00:00'), // a week away: shows its date
    acct('ops@shop.example.com', 0, '2026-11-10T20:00:00+00:00', { state: 'limit reached' }),
    acct('ops@advice.example.com', 0, '2026-11-11T20:00:00+00:00', { state: 'limit reached' }),
    acct('ops@events.example.com', 0, '2026-11-13T17:00:00+00:00', { state: 'limit reached' }),
  ],
};

const badge = usageBadge(READING, NOW);
const page = `<!doctype html><html><head><link rel="stylesheet" href="/static/app.css"></head><body>
<div class="app"><aside class="side" style="position:fixed;left:0;top:0;bottom:0;width:248px">
<nav class="side-nav main-nav">${'<a class="nav-item" href="#">Admin</a>'.repeat(14)}</nav>
<div class="side-foot">${badge}</div></aside>
<header class="top"><a href="#">TechTeamUp</a><div class="top-actions">${badge}</div></header>
<div class="col-resize" style="left:248px"></div>
<div class="ask-wrap" style="left:248px;width:560px"><form class="ask"><textarea placeholder="Ask Max anything"></textarea></form></div>
<button class="edge-tab" style="position:fixed;right:0;top:50%;width:26px;height:120px;z-index:2147483000">Feedback</button></div>
<script type="module">import { initFloats } from '/static/float.js'; import { initUsage } from '/static/usage.js'; initFloats(); initUsage();</script></body></html>`;

const measure = (sel) => {
  const el = document.querySelector(sel);
  const r = el.getBoundingClientRect();
  const rad = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0;
  const over = new Set();
  for (let y = r.top + 2; y < r.bottom - 2; y += 5) {
    for (let x = r.left + 2; x < r.right - 2; x += 5) {
      if ((x < r.left + rad || x > r.right - rad) && (y < r.top + rad || y > r.bottom - rad)) continue;
      if (x >= window.innerWidth || y >= window.innerHeight) continue;
      const hit = document.elementFromPoint(x, y);
      if (hit && !el.contains(hit)) over.add(hit.className || hit.tagName);
    }
  }
  const past = [];
  for (const d of el.querySelectorAll('*')) {
    const b = d.getBoundingClientRect();
    if (b.width && (b.right > r.right + 1 || b.left < r.left - 1)) past.push(d.textContent.trim().slice(0, 30));
  }
  const wrapped = [...el.querySelectorAll('.ua-a')].filter((a) => {
    const g = document.createRange();
    g.selectNodeContents(a.firstChild);
    return new Set([...g.getClientRects()].map((b) => Math.round(b.top))).size > 1;
  }).length;
  return { top: el.matches(':popover-open'), over: [...over], past, wrapped, inScreen: r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight };
};

test('usage detail: above everything, nothing past its edges, at desktop and phone sizes', { timeout: 90000 }, async (t) => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(page); }
    if (req.url.startsWith('/api/usage')) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ html: badge })); }
    const m = req.url.match(/^\/static\/([\w.-]+\.(js|css))/);
    if (m && fs.existsSync(path.join(pub, m[1]))) { res.writeHead(200, { 'Content-Type': m[2] === 'css' ? 'text/css' : 'text/javascript' }); return res.end(fs.readFileSync(path.join(pub, m[1]))); }
    res.writeHead(404);
    res.end();
  }).listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const results = {};
  for (const [w, h] of [[1100, 700], [1440, 900], [360, 740]]) {
    const tab = await browser.newPage({ viewport: { width: w, height: h } });
    const errors = [];
    tab.on('pageerror', (e) => errors.push(String(e.message)));
    await tab.goto(`http://127.0.0.1:${srv.address().port}/`);
    const where = w >= 1100 ? '.side-foot' : '.top-actions';
    await tab.click(`${where} details.usage > summary`);
    await tab.waitForFunction((s) => document.querySelector(`${s} .usage-pop`)?.matches(':popover-open'), where);
    const m = await tab.evaluate(measure, `${where} .usage-pop`);
    results[`${w}x${h}`] = m;
    assert.equal(m.top, true, `${w}x${h}: the detail is in the top layer`);
    assert.deepEqual(m.over, [], `${w}x${h}: nothing on the page is drawn over the detail`);
    assert.deepEqual(m.past, [], `${w}x${h}: nothing inside runs past its edges`);
    assert.equal(m.inScreen, true, `${w}x${h}: the detail is inside the screen`);
    if (w >= 1100) assert.equal(m.wrapped, 0, `${w}x${h}: account names stay on one line`);
    // A refresh while it is open keeps it open, in the top layer, without a page error.
    await tab.evaluate(async () => (await import('/static/usage.js')).refreshUsage());
    await tab.waitForTimeout(300);
    assert.equal(await tab.evaluate((s) => document.querySelector(`${s} .usage-pop`).matches(':popover-open'), where), true, `${w}x${h}: still open after a refresh`);
    // A click elsewhere closes it.
    await tab.mouse.click(w / 2, h - 40); // the Ask box
    await tab.waitForFunction((s) => !document.querySelector(`${s} .usage-pop`).matches(':popover-open'), where);
    assert.deepEqual(errors, []);
    await tab.close();
  }
  console.log(JSON.stringify({ proof: 'usage detail in the top layer, unobstructed, nothing past its edges', results }));
});
