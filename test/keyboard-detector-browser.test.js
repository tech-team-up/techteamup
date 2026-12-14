/* global window, document, FocusEvent */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

// The keyboard reporter fired when the owner typed, cleared the box and
// closed the keyboard himself 1.4s later (Back), which looks the same as a close by itself.
// It now reports only a close after a tap in the box with no typing since that stays closed
// (the spelling pop-up case). keyboard.js is left out here so that close stays closed.
const pub = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

test('keyboard reporter: a close after typing is the owner; a close after a tap that stays closed is reported', { timeout: 120000 }, async (t) => {
  const reports = [];
  const page = `<!doctype html><html><head><script src="/static/errors.js"></script></head><body>
    <textarea id="box" aria-label="Message Max"></textarea></body></html>`;
  const srv = http.createServer((req, res) => {
    if (req.url === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(page); }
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
  const phone = await browser.newContext({ viewport: { width: 412, height: 915 }, hasTouch: true, isMobile: true, userAgent: 'Mozilla/5.0 (Linux; Android 17; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Mobile Safari/537.36' });
  await phone.addInitScript(() => {
    const vv = new EventTarget();
    let h = 915;
    Object.defineProperty(vv, 'height', { get: () => h });
    Object.defineProperty(vv, 'width', { get: () => 412 });
    Object.defineProperty(vv, 'offsetTop', { get: () => 0 });
    Object.defineProperty(window, 'visualViewport', { get: () => vv });
    window.__kb = (up) => { h = up ? 520 : 915; vv.dispatchEvent(new Event('resize')); };
  });
  const tab = await phone.newPage();
  await tab.goto(`http://127.0.0.1:${srv.address().port}/`);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const closed = () => reports.filter((r) => r.message === 'Keyboard closed by itself while editing a message box');

  // 1. Type, clear the box, close the keyboard (Back): nothing to report.
  await tab.tap('#box');
  await tab.evaluate(() => window.__kb(true));
  await tab.keyboard.type('ks, ');
  for (let i = 0; i < 4; i++) await tab.keyboard.press('Backspace');
  await wait(1400);
  await tab.evaluate(() => window.__kb(false));
  await wait(1200);
  assert.equal(closed().length, 0, 'a close straight after typing is the owner closing it');

  // 2. Keyboard up, a tap in the box, no typing, the keyboard closes and stays closed: reported.
  await tab.evaluate(() => window.__kb(true));
  await wait(1100);
  await tab.tap('#box');
  await tab.evaluate(() => window.__kb(false));
  await wait(1200);
  assert.equal(closed().length, 1, 'a close after a tap that stays closed is reported');
  // 3. Leaving the app a few seconds after a tap in the box (home or recents gesture): the window loses
  // focus (focusout with no new target, the box stays document.activeElement), the keyboard goes down,
  // the page is hidden, then shown again. Not a close by itself: nothing to report, even though the
  // delayed check runs once the page is visible and focused again.
  const away = () => tab.evaluate(() => {
    document.hasFocus = () => false;
    window.dispatchEvent(new Event('blur'));
    document.getElementById('box').dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  });
  const hide = () => tab.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const back = () => tab.evaluate(() => {
    delete document.visibilityState;
    delete document.hasFocus;
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
  });
  // Same-message reports within 5 s are dropped as repeats, so each case waits that out first.
  await wait(5200);
  await tab.evaluate(() => window.__kb(true));
  await wait(1100);
  await tab.tap('#box');
  await wait(300);
  await away();
  await tab.evaluate(() => window.__kb(false));
  await hide();
  await wait(400);
  await back();
  await wait(1200);
  assert.equal(closed().length, 1, 'leaving the app with the box focused is not a close by itself');

  // 3b. The same with only the page going to the background after the close (no blur seen first).
  await wait(5200);
  await tab.focus('#box');
  await tab.evaluate(() => window.__kb(true));
  await wait(1100);
  await tab.tap('#box');
  await tab.evaluate(() => window.__kb(false));
  await hide();
  await wait(300);
  await back();
  await wait(1200);
  assert.equal(closed().length, 1, 'a close as the page goes to the background is not reported');

  // 4. Back in the app, the genuine case (tap in the box, keyboard closes, box and window still focused)
  // is still reported.
  await wait(5200);
  await tab.focus('#box');
  await tab.evaluate(() => window.__kb(true));
  await wait(1100);
  await tab.tap('#box');
  await tab.evaluate(() => window.__kb(false));
  await wait(1200);
  assert.equal(closed().length, 2, 'a close by itself after coming back is still reported');
});
