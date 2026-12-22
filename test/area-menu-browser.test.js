/* global document, innerWidth, getComputedStyle, matchMedia */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { layout } from '../src/views.js';

// A phone has no sidebar, so its top bar must reach every main area. It once showed two hand-picked
// links (Overview, Routines), so Chats (added to the sidebar only), Processes and Usage had no way in
// from a phone. The bar now has one area menu built from the same list as the sidebar: it names the
// area on screen and opens every area. Checked by markup (same links, same order as the sidebar) and
// by geometry on the real stylesheet at phone widths: the bar fits, the open menu is inside the
// screen and every link in it is on top where a thumb taps.
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const types = { '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png' };
const tags = ['Harbour Coffee Co', 'Acme Supplies', 'Sample Co', 'Systems'].map((name, i) => ({ id: i + 1, name, slug: name.toLowerCase().replace(/ /g, '-'), kind: 'brand', brand_key: name.split(' ').map((w) => w[0]).join(''), open: 3 }));
const usage = { session: null, fallback: false, note: null, retryAt: null, skipped: [], asOf: '2026-11-19T16:00:00+00:00', binding: { label: 'Current week', remaining: 100, resetsAt: '2026-11-21T05:00:00+00:00', applies: true, scope: 'account' }, provider: 'anthropic', account: 'Claude - ops@techteamup.test', model: 'claude-opus-5-5', pool: { remaining: 100, read: 5, total: 5 }, week: { remaining: 100, resetsAt: '2026-11-21T05:00:00+00:00' }, windows: [], accounts: [] };
const nav = { callRef: 'CHAT-1', urgent: null, tags, counts: { total: 12 }, projectReview: 3, signedIn: true, errors: false, feedback: false, usage };
const strip = (h) => h.split('<script').map((part, n) => (n ? part.slice(part.indexOf('</script>') + 9) : part)).join('');

const sideLinks = (html) => [...(html.match(/<nav class="side-nav main-nav">[\s\S]*?<\/nav>/) || [''])[0].matchAll(/<a href="([^"]*)" class="nav-item[^"]*">[\s\S]*?<span class="nav-label">([^<]+)<\/span>/g)].map((m) => [m[1], m[2]]);
const phoneLinks = (html) => [...(html.match(/<details class="area-menu">[\s\S]*?<\/details>/) || [''])[0].matchAll(/<a href="([^"]*)" class="menu-link area-link[^"]*"[^>]*>[\s\S]*?<span>([^<]+)<\/span>/g)].map((m) => [m[1], m[2]]);

test('the phone area menu opens every area the sidebar has, in the same order, and names the area on screen', () => {
  const html = layout({ title: 'Chats', page: 'home', nav, list: '<p>Chats</p>', active: 'chats' });
  const side = sideLinks(html);
  assert.ok(side.length >= 6, 'the sidebar lists the main areas');
  assert.deepEqual(phoneLinks(html), side, 'the phone menu has the same areas as the sidebar');
  assert.ok(side.some(([href]) => href === '/chats'), 'Chats is one of them');
  const menu = html.match(/<details class="area-menu">[\s\S]*?<\/details>/)[0];
  assert.match(menu, /<span class="area-here">Chats<\/span>/, 'the menu names the area on screen');
  assert.match(menu, /href="\/chats" class="menu-link area-link on" aria-current="page"/);
  // A page outside the main areas (settings, a workspace) still gets the menu.
  assert.match(layout({ title: 'My settings', page: 'wide', nav, wide: '<p>x</p>', active: '' }), /<details class="area-menu">[\s\S]*<span class="area-here">Menu<\/span>/);
  // Members see Tasks only, so there is nothing to pick between.
  const member = layout({ title: 'Inbox', page: 'home', nav: { ...nav, role: 'member' }, list: '<p>x</p>', active: 'inbox' });
  assert.doesNotMatch(member, /class="area-menu"/);
  assert.deepEqual(sideLinks(member).map(([, l]) => l), ['Tasks']);
});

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

test('on a phone the area menu fits the bar, opens inside the screen and every area in it can be tapped', async (t) => {
  const pages = {};
  for (const [p, active, page] of [['/', 'inbox', 'home'], ['/chats', 'chats', 'home'], ['/processes', 'processes', 'wide'], ['/settings', '', 'wide']]) {
    const body = page === 'wide' ? { wide: '<p>x</p>' } : { list: '<p>x</p>', chips: true };
    pages[p] = strip(layout({ title: 'x', page, nav, active, ...body }));
  }
  const srv = serve(pages).listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(() => srv.close());
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const base = `http://127.0.0.1:${srv.address().port}`;
  for (const w of [320, 360, 412, 448]) {
    for (const p of Object.keys(pages)) {
      const ctx = await browser.newContext({ viewport: { width: w, height: 760 }, isMobile: true, hasTouch: true });
      const tab = await ctx.newPage();
      await tab.goto(base + p);
      await tab.evaluate(() => document.fonts.ready);
      const at = `${w}px ${p}`;
      await tab.locator('.top .area-menu > summary').tap();
      const m = await tab.evaluate(() => {
        const onTop = (el) => { const r = el.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!hit && (hit === el || el.contains(hit)); };
        const menu = document.querySelector('.top .area-menu .menu');
        const r = menu.getBoundingClientRect();
        const bar = [...document.querySelectorAll('.top .logo, .top-actions > *')].map((e) => e.getBoundingClientRect());
        return {
          docWidth: document.documentElement.scrollWidth,
          open: document.querySelector('.top .area-menu').open,
          menu: { left: r.left, right: r.right, shown: getComputedStyle(menu).display !== 'none' },
          barPastEdge: bar.filter((b) => b.right > innerWidth + 0.5 || b.left < 0).length,
          links: [...menu.querySelectorAll('a')].map((a) => ({ href: a.getAttribute('href'), onTop: onTop(a), h: Math.round(a.getBoundingClientRect().height) })),
        };
      });
      assert.equal(m.docWidth, w, `${at}: no sideways scroll`);
      assert.equal(m.barPastEdge, 0, `${at}: the bar fits the screen`);
      assert.ok(m.open && m.menu.shown, `${at}: a tap opens the menu`);
      assert.ok(m.menu.left >= 0 && m.menu.right <= w, `${at}: the open menu is inside the screen (${m.menu.left}-${m.menu.right})`);
      assert.deepEqual(m.links.map((l) => l.href), ['/', '/overview', '/chats', '/routines', '/processes', '/usage'], `${at}: every area`);
      for (const l of m.links) {
        assert.ok(l.onTop, `${at}: ${l.href} is on top where it is tapped`);
        assert.ok(l.h >= 40, `${at}: ${l.href} is a full-size tap target (${l.h}px)`);
      }
      await ctx.close();
    }
  }
});

test('on a touch screen the Feedback tab steps aside while a text box has focus', async (t) => {
  const css = fs.readFileSync(path.join(root, 'public', 'app.css'), 'utf8');
  const html = `<!doctype html><meta charset="utf-8"><style>${css}</style><body><textarea id="t"></textarea><input id="c" type="checkbox"><button class="fbt-tab" style="position:fixed;right:0;bottom:140px;width:26px;height:80px">Feedback</button></body>`;
  const srv = serve({ '/': html }).listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(() => srv.close());
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  for (const touch of [true, false]) {
    const ctx = await browser.newContext({ viewport: touch ? { width: 412, height: 518 } : { width: 1366, height: 768 }, isMobile: touch, hasTouch: touch });
    const tab = await ctx.newPage();
    await tab.goto(`http://127.0.0.1:${srv.address().port}/`);
    const shown = () => tab.evaluate(() => getComputedStyle(document.querySelector('.fbt-tab')).display !== 'none');
    assert.equal(await tab.evaluate(() => matchMedia('(pointer: coarse)').matches), touch, 'the emulated pointer matches');
    assert.equal(await shown(), true, 'shown while nothing is being typed');
    await tab.focus('#t');
    assert.equal(await shown(), !touch, touch ? 'hidden while typing on a phone' : 'a computer keeps it while typing');
    await tab.focus('#c');
    assert.equal(await shown(), true, 'back once the text box loses focus');
    await ctx.close();
  }
});
