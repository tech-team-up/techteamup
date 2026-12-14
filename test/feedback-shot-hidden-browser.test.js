/* global document, Image */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

// The feedback screenshot froze a phone for half a minute on the task list, then took 15 seconds more.
// The list page holds every tab's rows (thousands of elements and their pictures) while showing one tab,
// and the capture copied, restyled and re-read the pictures of all of them to keep only the visible part.
// Then it waited for every lazy picture on the page to load, which the browser never does for ones
// out of sight, until its timeout. Parts the browser isn't drawing must be left out (their pictures never
// fetched), unloaded lazy pictures aren't waited for, and the capture stays quick.
const pub = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64');
const hiddenRows = Array.from({ length: 2000 }, (_, i) => `<li class="r"><span>Task ${i}</span><b>Working</b><i>3m ago</i><em>$1</em><span><span>a</span><span>b</span><span>c</span><span>d</span></span></li>`).join('');
const hiddenPics = Array.from({ length: 40 }, (_, i) => `<img src="/pic/hidden-${i}.png" width="40" height="40" alt=""${i % 2 ? ' loading="lazy"' : ''}>`).join('');
// Lazy pictures far below the fold on the shown tab: the browser leaves them unloaded until scrolled to.
const belowFold = `<div style="height:4000px"></div>${Array.from({ length: 10 }, (_, i) => `<img src="/pic/below-${i}.png" width="40" height="40" loading="lazy" alt="">`).join('')}`;
const page = `<!doctype html><html><head><style>
  html, body { margin: 0; background: #fff; }
  .shown { height: 300px; background: rgb(0, 160, 0); }
  .shown img { display: block; width: 60px; height: 60px; }
</style></head><body>
<section class="shown"><img src="/pic/visible.png" alt=""></section>
<section class="below">${belowFold}</section>
<section class="panel" hidden><ul>${hiddenRows}</ul>${hiddenPics}</section>
<div style="display:none"><img src="/pic/hidden-menu.png" alt=""></div>
<script type="module" src="/static/feedback/feedback-tab.js" data-endpoint="/api/feedback" data-app="Test"></script></body></html>`;

test('feedback screenshot: parts not drawn on screen are left out, quickly and without fetching their pictures', { timeout: 120000 }, async (t) => {
  const fetched = [];
  const srv = http.createServer((req, res) => {
    if (req.url === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(page); }
    if (req.url.startsWith('/pic/')) { fetched.push(req.url); res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' }); return res.end(PNG); }
    const m = req.url.match(/^\/static\/feedback\/([\w.-]+\.m?js)/);
    if (m && fs.existsSync(path.join(pub, 'feedback', m[1]))) { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(fs.readFileSync(path.join(pub, 'feedback', m[1]))); }
    res.writeHead(404); res.end();
  }).listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const tab = await browser.newPage({ viewport: { width: 448, height: 518 } });
  const errors = [];
  tab.on('pageerror', (e) => errors.push(String(e.message)));
  await tab.goto(`http://127.0.0.1:${srv.address().port}/`);
  await tab.waitForSelector('.fbt-tab');
  await tab.waitForFunction(() => document.querySelector('.shown img').complete);
  const before = fetched.length;

  const t0 = Date.now();
  await tab.click('.fbt-tab');
  await tab.waitForFunction(() => { const i = document.querySelector('[data-shot-img]'); return i && !i.hidden && i.src.startsWith('data:'); }, null, { timeout: 110000 });
  const ms = Date.now() - t0;
  const during = fetched.slice(before);

  const px = await tab.evaluate(async () => {
    const img = new Image();
    img.src = document.querySelector('[data-shot-img]').src;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0);
    const k = img.naturalWidth / 448;
    const at = (x, y) => [...g.getImageData(Math.round(x * k), Math.round(y * k), 1, 1).data.slice(0, 3)];
    return { shown: at(200, 150), below: at(200, 400) };
  });
  const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 40);
  assert.deepEqual(during.filter((u) => /hidden/.test(u)), [], 'no picture from a hidden part is fetched');
  assert.ok(during.includes('/pic/visible.png'), 'the visible picture is read for the copy');
  assert.ok(near(px.shown, [0, 160, 0]), `the visible part is drawn (got ${px.shown})`);
  assert.ok(near(px.below, [255, 255, 255]), `nothing is drawn for the hidden part (got ${px.below})`);
  // The old capture took over 15 seconds for this page (the wait ran to its timeout); the fixed one
  // takes about half a second. Generous, so a busy test machine doesn't fail it.
  assert.ok(ms < 6000, `screenshot ready in ${ms} ms`);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ proof: 'hidden tab left out of the screenshot', ms, fetchedDuring: during }));
});
