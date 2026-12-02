/* global document, Image */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

// Opening Feedback on a task whose conversation shows pictures from another website
// could fill the error log with 'GET https://other.example/... failed: Failed to fetch'
// reports. The screenshot reads every
// picture on the page to draw it; the other site refused, and the request reporter in
// public/errors.js reported the refusal as a fault in the app. Other sites' requests are not the
// app's faults, and the picture sent must still show what the person saw: a picture the other
// site lets the page read (when asked directly) is drawn, one it refuses is a plain placeholder,
// never an empty gap.
const pub = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

function png(w, h, [r, g, b]) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: w }, () => [r, g, b]).flat())]);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

test('feedback screenshot: other sites\' pictures are drawn or shown as a placeholder, and are never reported as app errors', { timeout: 120000 }, async (t) => {
  // The other website: one picture readable only when the request asks for it (like a real site
  // whose server adds Access-Control-Allow-Origin only when an Origin header is sent, cached for a
  // year with no Vary), one never readable.
  const otherHits = [];
  const other = http.createServer((req, res) => {
    otherHits.push(`${req.url} ${req.headers.origin ? 'origin' : 'no-origin'}`);
    const cors = req.headers.origin ? { 'Access-Control-Allow-Origin': '*' } : {};
    if (req.url.startsWith('/asked.png')) { res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=31536000, immutable', ...cors }); return res.end(png(40, 40, [230, 30, 30])); }
    if (req.url.startsWith('/refused.png')) { res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=31536000' }); return res.end(png(40, 40, [30, 30, 230])); }
    res.writeHead(404); res.end();
  }).listen(0); // every interface: 'localhost' may be ::1
  await once(other, 'listening');
  t.after(() => { other.closeAllConnections(); other.close(); });
  // 'localhost' and '127.0.0.1' are different origins: the pictures come from another site.
  const site = `http://localhost:${other.address().port}`;

  const reports = [];
  const page = `<!doctype html><html><head><script src="/static/errors.js"></script><style>
    html, body { margin: 0; background: #fff; }
    img { position: absolute; top: 40px; width: 200px; height: 200px; object-fit: cover; display: block; }
    #asked { left: 40px; } #refused { left: 300px; }
  </style></head><body>
  <img id="asked" src="${site}/asked.png" alt="" referrerpolicy="no-referrer">
  <img id="refused" src="${site}/refused.png" alt="" referrerpolicy="no-referrer">
  <script type="module" src="/static/feedback/feedback-tab.js" data-endpoint="/api/feedback" data-app="Test"></script></body></html>`;
  const srv = http.createServer((req, res) => {
    if (req.url === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(page); }
    if (req.url === '/healthz') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"ok":true,"up":999}'); }
    if (req.url === '/api/own-fail') return req.socket.destroy(); // one of the app's own requests failing
    if (req.url === '/api/errors') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => { try { reports.push(...JSON.parse(body)); } catch { /* */ } res.writeHead(204); res.end(); });
      return;
    }
    const m = req.url.match(/^\/static\/((?:feedback\/)?[\w.-]+\.m?js)/);
    if (m && fs.existsSync(path.join(pub, m[1]))) { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(fs.readFileSync(path.join(pub, m[1]))); }
    res.writeHead(404); res.end();
  }).listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(() => { srv.closeAllConnections(); srv.close(); });

  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const tab = await browser.newPage({ viewport: { width: 800, height: 400 } });
  const errors = [];
  tab.on('pageerror', (e) => errors.push(String(e.message)));
  await tab.goto(`http://127.0.0.1:${srv.address().port}/`);
  await tab.waitForSelector('.fbt-tab');
  await tab.waitForFunction(() => [...document.querySelectorAll("img[id]")].every((i) => i.complete && i.naturalWidth), null, { timeout: 15000 })
    .catch(async (e) => { throw new Error(`pictures did not load: ${JSON.stringify(await tab.evaluate(() => [...document.images].map((i) => [i.src, i.complete, i.naturalWidth])))} hits ${JSON.stringify(otherHits)}`, { cause: e }); });

  // The app's own failing request is still reported.
  await tab.evaluate(() => fetch('/api/own-fail').catch(() => {}));
  await tab.click('.fbt-tab');
  await tab.waitForFunction(() => { const i = document.querySelector('[data-shot-img]'); return i && !i.hidden && i.src.startsWith('data:'); }, null, { timeout: 60000 });
  await tab.waitForTimeout(2500); // a failed request is reported 1.5s later, after the health check

  const failed = reports.filter((r) => r.kind === 'fetch').map((r) => r.message);
  assert.deepEqual(failed.filter((m) => m.includes(site)), [], `no other site's request is reported (got ${JSON.stringify(failed)})`);
  assert.ok(failed.some((m) => m.includes('/api/own-fail')), `the app's own failed request is still reported (got ${JSON.stringify(failed)})`);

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
    // a quarter of the way in: clear of the placeholder's centred picture mark
    return { asked: at(90, 90), refused: at(350, 90), page: at(600, 300) };
  });
  const near = (a, b, d = 40) => a.every((v, i) => Math.abs(v - b[i]) < d);
  assert.ok(near(px.page, [255, 255, 255]), `page background (got ${px.page})`);
  assert.ok(near(px.asked, [230, 30, 30]), `a picture the other site lets the page read is drawn as it is on screen (got ${px.asked})`);
  const grey = px.refused.every((v) => v > 150 && v < 240) && Math.max(...px.refused) - Math.min(...px.refused) < 25;
  assert.ok(grey, `a picture the other site refuses is a plain grey placeholder, not an empty gap (got ${px.refused})`);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ proof: 'other sites\' pictures: drawn or placeholder, none reported', px, failed, otherHits }));
});
