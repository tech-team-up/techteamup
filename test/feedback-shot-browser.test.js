/* global document, Image, window */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

// A feedback screenshot taken with the inbox list scrolled showed no quick
// chat box. The box is pinned (sticky) to the foot of the list, so it stays put on screen while the
// list scrolls, but the capture shifted everything in the list up by the scroll, the box with it,
// moving it up the picture or out of it altogether. The picture must show pinned elements where they are.
const pub = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const rows = Array.from({ length: 60 }, (_, i) => `<div class="row">Row ${i + 1}</div>`).join('');
const page = `<!doctype html><html><head><style>
  html, body { margin: 0; height: 100%; overflow: hidden; background: #fff; }
  .list { position: absolute; left: 0; top: 0; width: 400px; height: 600px; overflow-y: auto; display: flex; flex-direction: column; background: #fff; }
  .head { position: sticky; top: 0; height: 40px; flex: none; background: rgb(0, 0, 255); }
  .row { height: 50px; flex: none; background: rgb(200, 200, 200); border-bottom: 2px solid #fff; }
  .foot { position: sticky; bottom: 0; height: 80px; flex: none; margin-top: auto; background: rgb(255, 0, 0); }
</style></head><body><div class="list"><div class="head"></div>${rows}<div class="foot"></div></div>
<script type="module" src="/static/feedback/feedback-tab.js" data-endpoint="/api/feedback" data-app="Test"></script></body></html>`;

test('feedback screenshot: pinned header and footer of a scrolled list are drawn where they are on screen', { timeout: 90000 }, async (t) => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(page); }
    const m = req.url.match(/^\/static\/feedback\/([\w.-]+\.m?js)/);
    if (m && fs.existsSync(path.join(pub, 'feedback', m[1]))) { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(fs.readFileSync(path.join(pub, 'feedback', m[1]))); }
    res.writeHead(404); res.end();
  }).listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const tab = await browser.newPage({ viewport: { width: 800, height: 700 } });
  const errors = [];
  tab.on('pageerror', (e) => errors.push(String(e.message)));
  await tab.goto(`http://127.0.0.1:${srv.address().port}/`);
  await tab.waitForSelector('.fbt-tab');

  // Scrolled far past the footer's height: the old capture moved it off the top of the picture.
  await tab.evaluate(() => { document.querySelector('.list').scrollTop = 1500; });
  const live = await tab.evaluate(() => {
    const r = (s) => document.querySelector(s).getBoundingClientRect();
    return { head: r('.head').top, foot: r('.foot').top, scroll: document.querySelector('.list').scrollTop };
  });
  assert.deepEqual(live, { head: 0, foot: 520, scroll: 1500 }, 'on screen: header pinned at the top, footer at the foot');

  await tab.click('.fbt-tab');
  await tab.waitForFunction(() => { const i = document.querySelector('[data-shot-img]'); return i && !i.hidden && i.src.startsWith('data:'); }, null, { timeout: 60000 });
  const px = await tab.evaluate(async () => {
    const img = new Image();
    img.src = document.querySelector('[data-shot-img]').src;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0);
    const k = img.naturalWidth / 800;
    const at = (x, y) => [...g.getImageData(Math.round(x * k), Math.round(y * k), 1, 1).data.slice(0, 3)];
    return { head: at(200, 20), foot: at(200, 560), middle: at(200, 300), size: [img.naturalWidth, img.naturalHeight] };
  });
  const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 40);
  assert.ok(near(px.foot, [255, 0, 0]), `footer drawn at the foot of the list (got ${px.foot})`);
  assert.ok(near(px.head, [0, 0, 255]), `header drawn at the top of the list (got ${px.head})`);
  assert.ok(near(px.middle, [200, 200, 200]) || near(px.middle, [255, 255, 255]), `rows in between (got ${px.middle})`);

  // The page is left exactly as it was.
  const after = await tab.evaluate(() => ({
    marks: document.querySelectorAll('[data-shot-scroll], [data-shot-pin], [data-shot-move], [data-shot-stuck], [data-shot-lift]').length,
    styles: [...document.querySelectorAll('.head, .foot')].map((n) => n.getAttribute('style')),
    foot: document.querySelector('.foot').getBoundingClientRect().top,
    scroll: document.querySelector('.list').scrollTop,
  }));
  assert.deepEqual(after, { marks: 0, styles: [null, null], foot: 520, scroll: 1500 });
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ proof: 'scrolled list: sticky header and footer drawn in place', px }));
});

// A bottom menu, a header or a floating button fixed to the window was drawn higher up a scrolled page, over the
// content, by the distance scrolled: the copy shifts the page up and carried them with it.
const long = `<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>
  body { margin: 0; background: #fff; } .row { height: 100px; background: rgb(200, 200, 200); border-bottom: 2px solid #fff; }
  header { position: fixed; top: 0; left: 0; right: 0; height: 50px; background: rgb(0, 0, 255); z-index: 5; }
  .sub { position: sticky; top: 50px; height: 30px; background: rgb(255, 200, 0); }
  nav { position: fixed; bottom: 0; left: 0; right: 0; height: 60px; background: rgb(255, 0, 0); }
  .gap { height: 20px; margin: 0 0 40px; } /* the space under it passes through both its parents */
  .round { position: fixed; left: 50%; bottom: 100px; width: 80px; height: 80px; transform: translateX(-50%); background: rgb(0, 160, 0); }
</style></head><body><div><header></header><main style="padding-top:50px"><div class="sub"></div><div><div><p class="gap"></p></div></div>${'<div class="row"></div>'.repeat(30)}</main><div class="round"></div></div><nav></nav>
<script>setInterval(() => { for (const n of document.querySelectorAll('*')) for (const a of [...n.attributes]) if (a.name.startsWith('data-shot-') && !/img|state|include/.test(a.name)) n.removeAttribute(a.name); }, 5); // a live page that refreshes itself takes marks off</script>
<script type="module" src="/static/feedback/feedback-tab.js" data-endpoint="/api/feedback" data-app="Test"></script></body></html>`;

test('feedback screenshot: on a scrolled phone page the header, bottom menu and floating button are where they are on screen', { timeout: 90000 }, async (t) => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(long); }
    const m = req.url.match(/^\/static\/feedback\/([\w.-]+\.m?js)/);
    if (m && fs.existsSync(path.join(pub, 'feedback', m[1]))) { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(fs.readFileSync(path.join(pub, 'feedback', m[1]))); }
    res.writeHead(404); res.end();
  }).listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 40);
  for (const y of [0, 700]) {
    const tab = await browser.newPage({ viewport: { width: 412, height: 915 } });
    await tab.goto(`http://127.0.0.1:${srv.address().port}/`);
    await tab.waitForSelector('.fbt-tab');
    await tab.evaluate((to) => window.scrollTo(0, to), y);
    assert.equal(await tab.evaluate(() => window.scrollY), y);
    await tab.click('.fbt-tab');
    await tab.waitForFunction(() => { const i = document.querySelector('[data-shot-img]'); return i && !i.hidden && i.src.startsWith('data:'); }, null, { timeout: 60000 });
    const px = await tab.evaluate(async () => {
      const img = new Image();
      img.src = document.querySelector('[data-shot-img]').src;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.naturalWidth; c.height = img.naturalHeight;
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0);
      const k = img.naturalWidth / 412;
      const at = (x, top) => [...g.getImageData(Math.round(x * k), Math.round(top * k), 1, 1).data.slice(0, 3)];
      return { header: at(200, 25), sub: at(200, 65), round: at(206, 775), gap: at(200, 120), row: at(200, 150), menu: at(200, 885), marks: document.querySelectorAll('[data-shot-pin], [data-shot-move], [data-shot-scroll], [data-shot-stuck], [data-shot-lift]').length };
    });
    assert.ok(near(px.header, [0, 0, 255]), `header, scrolled ${y} (got ${px.header})`);
    assert.ok(near(px.sub, [255, 200, 0]), `sticky line under the header, scrolled ${y} (got ${px.sub})`);
    if (!y) assert.ok(near(px.gap, [255, 255, 255]) && near(px.row, [200, 200, 200]), `the space above the first row (got ${px.gap} then ${px.row})`);
    assert.ok(near(px.round, [0, 160, 0]), `floating button, scrolled ${y} (got ${px.round})`);
    assert.ok(near(px.menu, [255, 0, 0]), `bottom menu, scrolled ${y} (got ${px.menu})`);
    assert.equal(px.marks, 0, 'the page is left as it was');
    await tab.close();
  }
});
