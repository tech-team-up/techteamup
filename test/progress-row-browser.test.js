/* global document */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { layout, taskRow, setEstimateOf } from '../src/views.js';

// A Working row reads "17 min left · (ring) 21%": the time left is the main figure and leads, and the
// ring sits beside the percent it draws. With the ring next to the time it read as a picture of the
// time, which it is not. Checked by geometry on the real stylesheet at phone and computer widths:
// time, then the ring, then the percent, the ring touching the percent and on its line, the time
// starting at the same place on every row, and what follows the time lined up row to row.
// SHOTS_DIR=... saves a screenshot of each size.
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const types = { '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
const MIN = 60_000;

function serve(pages) {
  return http.createServer((req, res) => {
    const u = decodeURIComponent(req.url.split('?')[0]);
    if (pages[u]) return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(pages[u]);
    const file = u.startsWith('/static/v/') ? path.join(root, 'public', u.split('/').slice(4).join('/'))
      : u.startsWith('/static/') ? path.join(root, 'public', u.slice(8))
        : u.startsWith('/fonts/geist/') ? path.join(root, 'node_modules', '@fontsource-variable', 'geist', 'files', u.slice(13)) : null;
    if (!file || !fs.existsSync(file)) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream' }).end(fs.readFileSync(file));
  });
}

test('a Working row puts the ring beside the percent, after the time left', async (t) => {
  const now = Date.now();
  const cases = {
    'ABC-1': { start: now - 4 * MIN, end: now + 17 * MIN },
    'ABC-2': { start: now - 130 * MIN, end: now + 74 * MIN, stepsPct: 96 },
    'ABC-3': { start: now - 60 * MIN, end: now - 12 * MIN },
    'ABC-4': { start: now - 200 * MIN, beyond: true, stepsPct: 40 },
    'ABC-5': { start: now - 200 * MIN, beyond: true },
  };
  setEstimateOf((x) => cases[x.ref] || null);
  t.after(() => setEstimateOf(null));
  const rows = Object.keys(cases).map((ref, i) => taskRow({ ref, title: `Working task ${i + 1}`, status: 'working', priority: 'normal', updated_at: now - 3 * MIN, used_cost: 29.4, tags: [{ kind: 'brand', name: 'Systems', slug: 'systems', key: 'SYS' }] }, { now: 'Reading the page' })).join('');
  const strip = (h) => h.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '');
  const pages = { '/': strip(layout({ title: 'Inbox', page: 'home', nav: { signedIn: false, tags: [], counts: {} }, list: `<div class="rows">${rows}</div>`, active: 'inbox' })) };
  const srv = serve(pages).listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(() => srv.close());
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const shots = process.env.SHOTS_DIR || '';
  for (const [name, view] of [['small-phone', { width: 360, height: 800, isMobile: true, hasTouch: true }], ['phone', { width: 412, height: 900, isMobile: true, hasTouch: true }], ['computer', { width: 1440, height: 900 }]]) {
    const ctx = await browser.newContext({ viewport: { width: view.width, height: view.height }, isMobile: !!view.isMobile, hasTouch: !!view.hasTouch, deviceScaleFactor: 2 });
    const page = await ctx.newPage();
    await page.goto(`http://127.0.0.1:${srv.address().port}/`);
    const got = await page.evaluate(() => [...document.querySelectorAll('.row-prog')].map((el) => {
      const r = (n) => (n ? n.getBoundingClientRect() : null);
      const time = r(el.querySelector('.rp-t'));
      const ring = r(el.querySelector('.pring'));
      const pctEl = el.querySelector('.rp-p > span:last-child');
      const pct = r(pctEl);
      const next = r(el.nextElementSibling);
      const meta = el.closest('.row-meta');
      const lines = new Set([...meta.children].map((c) => Math.round(c.getBoundingClientRect().top))).size;
      return { text: el.textContent, time: time && { l: time.left, r: time.right }, ring: ring && { l: ring.left, r: ring.right, mid: (ring.top + ring.bottom) / 2 }, pct: pct && { l: pct.left, mid: (pct.top + pct.bottom) / 2, text: pctEl.textContent }, nextLeft: next && next.left, lines, clipped: el.querySelector('.rp-t').scrollWidth > el.querySelector('.rp-t').clientWidth };
    }));
    if (shots) await page.locator('.rows').screenshot({ path: path.join(shots, `progress-row-${name}.png`) });
    await ctx.close();
    assert.equal(got.length, 5, name);
    for (const g of got) {
      assert.ok(g.ring.l >= g.time.r, `${name}: the ring comes after the time left (${g.text})`);
      assert.equal(g.clipped, false, `${name}: the time is not cut short (${g.text})`);
      if (g.pct) {
        assert.ok(g.pct.l >= g.ring.r && g.pct.l - g.ring.r <= 6, `${name}: the ring sits right beside its percent (${g.text})`);
        assert.ok(Math.abs(g.pct.mid - g.ring.mid) <= 3, `${name}: ring and percent on one line (${g.text})`);
      }
    }
    assert.equal(new Set(got.map((g) => Math.round(g.time.l))).size, 1, `${name}: every row's time starts at the same place`);
    assert.equal(new Set(got.map((g) => Math.round(g.nextLeft))).size, 1, `${name}: what follows the time lines up row to row`);
    assert.deepEqual(got.map((g) => g.pct?.text ?? null), ['19%', '96%', '99%', '40%', null], name);
  }
});
