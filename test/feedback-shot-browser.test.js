/* global document, Image, window, getComputedStyle */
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
  input { position: fixed; left: 10px; top: 400px; width: 120px; height: 50px; border: 0; padding: 0; font: 50px/1 monospace; color: #000; background: #fff; } input::placeholder { color: rgb(255, 0, 255); }
</style></head><body><div><header></header><main style="padding-top:50px"><div class="sub"></div><div><div><p class="gap"></p></div></div>${'<div class="row"></div>'.repeat(30)}</main><div class="round"></div></div><nav></nav><input placeholder="HHHH">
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
      return { header: at(200, 25), sub: at(200, 65), round: at(206, 775), hint: Array.from({ length: 100 }, (_, i) => at(15 + i, 425)), gap: at(200, 120), row: at(200, 150), menu: at(200, 885), marks: document.querySelectorAll('[data-shot-pin], [data-shot-move], [data-shot-scroll], [data-shot-stuck], [data-shot-lift], [data-shot-hint]').length };
    });
    assert.ok(near(px.header, [0, 0, 255]), `header, scrolled ${y} (got ${px.header})`);
    assert.ok(near(px.sub, [255, 200, 0]), `sticky line under the header, scrolled ${y} (got ${px.sub})`);
    if (!y) assert.ok(near(px.gap, [255, 255, 255]) && near(px.row, [200, 200, 200]), `the space above the first row (got ${px.gap} then ${px.row})`);
    assert.ok(near(px.round, [0, 160, 0]), `floating button, scrolled ${y} (got ${px.round})`);
    assert.ok(px.hint.some((c) => near(c, [255, 0, 255])) && !px.hint.some((c) => near(c, [0, 0, 0])), 'the hint in an empty field keeps its own colour, not that of typed words');
    assert.ok(near(px.menu, [255, 0, 0]), `bottom menu, scrolled ${y} (got ${px.menu})`);
    assert.equal(px.marks, 0, 'the page is left as it was');
    await tab.close();
  }
});

// A list page of hundreds of rows took half a minute: every row was copied, though only the window is drawn. Rows off
// screen are now copied as empty boxes of their own size, so the picture is quick and nothing in it moves.
const colour = (i) => [40 + (i * 53) % 200, 40 + (i * 97) % 200, 40 + (i * 151) % 200];
const many = `<!doctype html><html><head><style>
  body { margin: 0; background: #fff; } main { columns: 300px 2; column-gap: 20px; } section { margin: 0 0 18px; } h2 { margin: 25px 0 10px; height: 20px; }
  .row { break-inside: avoid; margin-bottom: 6px; } .row p { margin: 0; } select { display: block; }
</style></head><body><main>${Array.from({ length: 12 }, (_, s) => `<section><div><h2>Part ${s}</h2></div>${Array.from({ length: 40 }, (_x, i) => `<div class="row" style="height:${40 + (i * 13) % 50}px;background:rgb(${colour(s * 40 + i)})"><p><b></b><i></i></p><details><summary></summary>${'<div><span></span></div>'.repeat(5)}</details></div>`).join('')}</section>`).join('')}</main>
<script>window.copied = 0; const real = window.getComputedStyle; window.getComputedStyle = (n, p) => { if (p === '::before') window.copied++; return real.call(window, n, p); }; // the library asks this once for every part it copies</script>
<script type="module" src="/static/feedback/feedback-tab.js" data-endpoint="/api/feedback" data-app="Test"></script></body></html>`;

// the same for a table, which takes its column widths from its first row
const sheet = `<!doctype html><html><head><style>body { margin: 0; background: #fff; } table { table-layout: fixed; width: 100%; border-spacing: 0; } td { padding: 0; }</style></head>
<body><table><thead><tr><th style="width:20%">A</th><th style="width:60%">B</th><th>C</th></tr></thead><tbody>${Array.from({ length: 480 }, (_, i) => `<tr class="row" style="height:${30 + (i * 13) % 40}px;background:rgb(${colour(i)})"><td><b></b></td><td><i></i></td><td><u></u></td></tr>`).join('')}</tbody></table>
<script>window.copied = 0; const real = window.getComputedStyle; window.getComputedStyle = (n, p) => { if (p === '::before') window.copied++; return real.call(window, n, p); }; // the library asks this once for every part it copies</script>
<script type="module" src="/static/feedback/feedback-tab.js" data-endpoint="/api/feedback" data-app="Test"></script></body></html>`;

for (const [what, page] of [['a page of hundreds of rows', many], ['a long table', sheet]]) test(`feedback screenshot: ${what} copies only what is on screen, and nothing moves`, { timeout: 90000 }, async (t) => {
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
  await tab.goto(`http://127.0.0.1:${srv.address().port}/`);
  await tab.waitForSelector('.fbt-tab');
  for (const y of [0, 5000]) {
    await tab.evaluate((to) => { window.scrollTo(0, to); window.copied = 0; }, y);
    // the middle of every row on screen, and its own colour
    const rows = await tab.evaluate(() => [...document.querySelectorAll('.row')].map((n) => ({ r: n.getBoundingClientRect(), c: getComputedStyle(n).backgroundColor.match(/\d+/g).map(Number) }))
      .filter(({ r }) => r.top >= 0 && r.bottom <= window.innerHeight).flatMap(({ r, c }) => [r.top + 4, r.bottom - 4].map((top) => ({ x: r.left + r.width / 2, top, c }))));
    assert.ok(rows.length > 20, `rows on screen (${rows.length})`);
    await tab.click('.fbt-tab');
    await tab.waitForFunction(() => { const i = document.querySelector('[data-shot-img]'); return i && !i.hidden && i.src.startsWith('data:'); }, null, { timeout: 60000 });
    const wrong = await tab.evaluate(async (points) => {
      const img = new Image();
      img.src = document.querySelector('[data-shot-img]').src;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.naturalWidth; c.height = img.naturalHeight;
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0);
      const k = img.naturalWidth / 800;
      return points.filter((p) => { const at = g.getImageData(Math.round(p.x * k), Math.round(p.top * k), 1, 1).data; return p.c.some((v, i) => Math.abs(v - at[i]) > 25); });
    }, rows);
    assert.deepEqual(wrong, [], `every row is where it is on screen, scrolled ${y}`);
    const { copied, marks, all } = await tab.evaluate(() => ({ copied: window.copied, marks: document.querySelectorAll('[data-shot-box], [data-shot-gap], [data-shot-move]').length, all: document.querySelectorAll('body *').length }));
    assert.ok(copied > 50 && copied < 900, `${copied} parts copied of ${all}`);
    assert.equal(marks, 0, 'the page is left as it was');
    await tab.click('.fbt-x');
  }
});
