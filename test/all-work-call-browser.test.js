/* global document, innerWidth, getComputedStyle */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { layout, setCalls } from '../src/views.js';

// The Call about all your work once lived only in the phone top bar, which is
// hidden from 1100px, so a computer had no general Call at all; and once that Call joined the top
// bar, the bar ran past the screen on phones from 393px to 412px (the Find button cut off, the page
// scrolling sideways) and at 320-375px. Checked by geometry on the real page frame and stylesheet:
// on a phone or tablet every top bar control is inside the screen and is the topmost element at
// its centre; on a computer the sidebar carries the Call, worded as on the phone, on top and clear
// of everything, with the sidebar open or folded to its icon rail.
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const types = { '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png' };
const tags = ['Harbour Coffee Co', 'Acme Supplies', 'Sample Co', 'Systems'].map((name, i) => ({ id: i + 1, name, slug: name.toLowerCase().replace(/ /g, '-'), kind: 'brand', brand_key: name.split(' ').map((w) => w[0]).join(''), open: 3 }));
// The widest figure the bar can carry: a single pool figure of 100%.
const usage = { session: null, fallback: false, note: null, retryAt: null, skipped: [], asOf: '2026-11-19T16:00:00+00:00', binding: { label: 'Current week', remaining: 100, resetsAt: '2026-11-21T05:00:00+00:00', applies: true, scope: 'account' }, provider: 'anthropic', account: 'Claude - ops@techteamup.test', model: 'claude-opus-5-5', pool: { remaining: 100, read: 5, total: 5 }, week: { remaining: 100, resetsAt: '2026-11-21T05:00:00+00:00' }, windows: [], accounts: [] };
const nav = { callRef: 'CHAT-1', urgent: null, tags, counts: { total: 12 }, projectReview: 3, signedIn: true, errors: false, feedback: false, usage };

function serve(pages) {
  return http.createServer((req, res) => {
    const u = decodeURIComponent(req.url.split('?')[0]);
    if (pages[u]) return res.writeHead(200, { 'content-type': 'text/html' }).end(pages[u]);
    const file = u.startsWith('/static/v/') ? path.join(root, 'public', u.split('/').slice(4).join('/'))
      : u.startsWith('/static/') ? path.join(root, 'public', u.slice(8))
        : u.startsWith('/fonts/geist/') ? path.join(root, 'node_modules', '@fontsource-variable', 'geist', 'files', u.slice(13)) : null;
    if (!file || !fs.existsSync(file)) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream' }).end(fs.readFileSync(file));
  });
}

const check = () => {
  const vis = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden'; };
  const onTop = (el) => { const r = el.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!hit && (hit === el || el.contains(hit)); };
  const top = document.querySelector('.top');
  const controls = vis(top) ? [...top.querySelectorAll('.logo, .top-actions > *')] : [];
  const calls = [...document.querySelectorAll('[data-call][data-title="All your work"]')].filter(vis);
  return {
    vw: innerWidth,
    docWidth: document.documentElement.scrollWidth,
    topShown: vis(top),
    pastEdge: controls.filter((e) => e.getBoundingClientRect().right > innerWidth || e.getBoundingClientRect().left < 0).map((e) => e.className),
    covered: controls.filter((e) => !onTop(e)).map((e) => e.className),
    calls: calls.map((e) => ({ where: e.closest('.side') ? 'side' : e.closest('.top') ? 'top' : 'other', label: e.querySelector('.nav-label')?.textContent || '', aria: e.getAttribute('aria-label'), title: e.title, onTop: onTop(e), w: Math.round(e.getBoundingClientRect().width), right: e.getBoundingClientRect().right })),
  };
};

test('the Call about all your work is on every screen size and the phone top bar fits the screen', async (t) => {
  setCalls(true);
  t.after(() => setCalls(false));
  const strip = (h) => h.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '');
  const pages = {
    '/': strip(layout({ title: 'Inbox', page: 'home', nav, list: '<p>Inbox</p>', chips: true, active: 'inbox' })),
    '/overview': strip(layout({ title: 'Overview', page: 'overview', nav, list: '<p>Overview</p>', active: 'overview' })),
    '/routines': strip(layout({ title: 'Routines', page: 'list', nav, list: '<p>Routines</p>', active: 'routines' })),
    '/usage': strip(layout({ title: 'Usage', page: 'wide', nav, wide: '<p>Usage</p>', active: 'usage' })),
  };
  const srv = serve(pages).listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(() => srv.close());
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const base = `http://127.0.0.1:${srv.address().port}`;
  const results = {};
  for (const w of [320, 360, 375, 390, 393, 412, 430, 768, 1024, 1100, 1440]) {
    for (const side of w >= 1100 ? ['open', 'hidden'] : ['open']) {
      for (const p of Object.keys(pages)) {
        const ctx = await browser.newContext({ viewport: { width: w, height: 800 }, isMobile: w < 1100, hasTouch: w < 1100 });
        const tab = await ctx.newPage();
        await tab.goto(base + p);
        if (side === 'hidden') await tab.evaluate(() => { document.documentElement.dataset.side = 'hidden'; });
        await tab.evaluate(() => document.fonts.ready);
        const m = await tab.evaluate(check);
        const at = `${w}px ${p}${side === 'hidden' ? ' (sidebar folded)' : ''}`;
        results[at] = { docWidth: m.docWidth, calls: m.calls.map((c) => `${c.where} ${c.w}px`) };
        assert.equal(m.docWidth, w, `${at}: the page never scrolls sideways`);
        assert.equal(m.calls.length, 1, `${at}: exactly one Call about all your work on screen`);
        const c = m.calls[0];
        assert.equal(c.onTop, true, `${at}: nothing is drawn over the Call`);
        assert.equal(c.aria, 'Call Assistant about all your work', `${at}: the Call says who and what, as on the phone`);
        assert.equal(c.title, 'Call Assistant about all your work', `${at}: same tooltip as on the phone`);
        if (w >= 1100) {
          assert.equal(m.topShown, false, `${at}: the top bar is hidden on a computer`);
          assert.equal(c.where, 'side', `${at}: the sidebar carries the Call`);
          if (side === 'open') assert.equal(c.label, 'Call Assistant', `${at}: labelled in the sidebar`);
        } else {
          assert.equal(c.where, 'top', `${at}: the top bar carries the Call`);
          assert.deepEqual(m.pastEdge, [], `${at}: every top bar control is inside the screen`);
          assert.deepEqual(m.covered, [], `${at}: every top bar control is on top at its centre`);
        }
        await ctx.close();
      }
    }
  }
  console.log(JSON.stringify({ proof: 'Call about all your work on every size, phone top bar inside the screen', results }));
});
