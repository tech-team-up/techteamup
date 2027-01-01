/* global document, window */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

// On Android, closing Chrome's spelling pop-up (a tap anywhere, or Back) also closes the
// keyboard, while the box stays focused; it takes another tap to get it back. The owner's phone
// recorded it: a tap in the box, the correction, a tap in the box, then the visible area grew back
// to full with no blur. keyboard.js gives the keyboard back (focus off and back on, cursor kept)
// when that happens right after a tap in the box with no typing since. The phone's keyboard is
// played here by a stand-in visualViewport whose height drops while the keyboard is up.
const pub = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

test('keyboard comes back after the spelling pop-up closes it; a close after typing is left alone', { timeout: 120000 }, async (t) => {
  const reports = [];
  const page = `<!doctype html><html><head><script src="/static/errors.js"></script><script src="/static/keyboard.js"></script></head><body>
    <textarea id="box" aria-label="Message Max">We have recieve and more</textarea><button id="other">Other</button></body></html>`;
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
  // The phone's keyboard: the visible area is 915 high without it and 520 with it.
  const standIn = () => {
    const vv = new EventTarget();
    let h = 915;
    Object.defineProperty(vv, 'height', { get: () => h });
    Object.defineProperty(vv, 'width', { get: () => 412 });
    Object.defineProperty(vv, 'offsetTop', { get: () => 0 });
    Object.defineProperty(vv, 'offsetLeft', { get: () => 0 });
    Object.defineProperty(window, 'visualViewport', { get: () => vv });
    window.__kb = (up) => { h = up ? 520 : 915; vv.dispatchEvent(new Event('resize')); };
    // As on the phone: a box taking the focus while the keyboard is down brings it up.
    document.addEventListener('focusin', (e) => { if (e.target.id === 'box' && h === 915) window.__kb(true); });
    window.__focuses = 0;
    document.addEventListener('focusin', () => { window.__focuses++; });
  };
  await phone.addInitScript(standIn);
  const tab = await phone.newPage();
  await tab.goto(`http://127.0.0.1:${srv.address().port}/`);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const state = () => tab.evaluate(() => ({ focused: document.activeElement.id, start: document.getElementById('box').selectionStart, end: document.getElementById('box').selectionEnd, focuses: window.__focuses }));
  // One tap at a time, as a person taps. Three within half a second are a triple tap to Chrome: it selects the
  // whole message, the next typing replaces it, and the cursor has nowhere left to go.
  const tap = async () => { await wait(700); await tab.tap('#box'); };
  const open = async () => { await tap(); await tab.evaluate(() => window.__kb(true)); };

  // 1. The keyboard is up; a tap on a misspelt word (Chrome opens its pop-up); the next tap
  //    closes the pop-up and Chrome closes the keyboard with it, the box still focused.
  await open();
  await tab.evaluate(() => document.getElementById('box').setSelectionRange(10, 10));
  await tap();
  await tab.evaluate(() => document.getElementById('box').setSelectionRange(10, 10));
  let before = await state();
  await tab.evaluate(() => window.__kb(false));
  let after = await state();
  assert.equal(after.focused, 'box', 'the box keeps the focus');
  assert.equal(after.focuses, before.focuses + 1, 'the box was focused again, which opens the keyboard');
  assert.deepEqual([after.start, after.end], [10, 10], 'the cursor stays where it was');

  // 2. A second close straight after (the owner pressing Back again) is left alone.
  await tab.evaluate(() => window.__kb(true));
  before = await state();
  await tab.evaluate(() => window.__kb(false));
  assert.equal((await state()).focuses, before.focuses, 'at most once per tap');

  // 3. Typing after the tap, then closing the keyboard (Back, the down arrow): the owner's choice.
  await open();
  await tap();
  await tab.keyboard.type(' ok');
  before = await state();
  await tab.evaluate(() => window.__kb(false));
  assert.equal((await state()).focuses, before.focuses, 'a close after typing is left alone');

  assert.match(await tab.evaluate(() => document.getElementById('box').value), /^We have recieve and more/, 'the message is still there');

  // 4. On an Android phone: the keyboard down, a tap on a word in the box
  //    brings it up and opens the pop-up, the next tap closes both. Given back, once.
  await tab.evaluate(() => window.__kb(false));
  await wait(50);
  await tap();
  await tab.evaluate(() => document.getElementById('box').setSelectionRange(5, 5));
  before = await state();
  await tab.evaluate(() => { window.__kb(true); window.__kb(false); });
  after = await state();
  assert.equal(after.focused, 'box');
  assert.equal(after.focuses, before.focuses + 1, 'a tap that brought the keyboard up counts too');
  assert.deepEqual([after.start, after.end], [5, 5], 'the cursor stays where it was');
  await tab.evaluate(() => { window.__kb(true); window.__kb(false); });
  assert.equal((await state()).focuses, before.focuses + 1, 'still once per tap');

  // 5. The keyboard reporter sends nothing for a keyboard that came straight back.
  await wait(1500);
  assert.equal(reports.filter((r) => r.message === 'Keyboard closed by itself while editing a message box').length, 0);

  // An iPhone: Done just closes the keyboard (it is Chrome on Android's fault).
  const iphone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' });
  await iphone.addInitScript(standIn);
  const ip = await iphone.newPage();
  await ip.goto(`http://127.0.0.1:${srv.address().port}/`);
  await ip.tap('#box');
  await ip.evaluate(() => window.__kb(true));
  await ip.tap('#box');
  const ipBefore = await ip.evaluate(() => window.__focuses);
  await ip.evaluate(() => window.__kb(false));
  assert.equal(await ip.evaluate(() => window.__focuses), ipBefore, 'an iPhone is left alone');

  // A computer: never touched.
  const desk = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const d = await desk.newPage();
  await d.goto(`http://127.0.0.1:${srv.address().port}/`);
  assert.equal(await d.evaluate(() => typeof window.__kb), 'undefined');
});
