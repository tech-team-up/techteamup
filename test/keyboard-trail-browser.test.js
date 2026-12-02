/* global document */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

// On an Android phone the keyboard went away as the owner went to correct a word in a message box,
// and it never did on our test phones. The error reporter now keeps the last few seconds of what
// the box saw and reports it when the box loses focus with nothing else tapped (with who called
// blur). A tap on another control, a send, or a page without a touch screen report nothing.
const pub = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

test('keyboard trail: a message box that loses focus by itself is reported with its trail; a tap elsewhere or a send is not', { timeout: 120000 }, async (t) => {
  const reports = [];
  const page = `<!doctype html><html><head><script src="/static/errors.js"></script></head><body>
    <form id="f" onsubmit="event.preventDefault(); this.querySelector('textarea').value=''"><textarea id="box" aria-label="Message Max"></textarea><button id="send">Send</button></form>
    <button id="other">Other</button></body></html>`;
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
  const url = `http://127.0.0.1:${srv.address().port}/`;
  const kb = () => reports.filter((r) => r.kind === 'keyboard');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  // A phone.
  const phone = await browser.newContext({ viewport: { width: 412, height: 915 }, hasTouch: true, isMobile: true });
  const tab = await phone.newPage();
  await tab.goto(url);

  // 1. Typing, then a tap on another control takes the focus: nothing to report.
  await tab.tap('#box');
  await tab.keyboard.type('hello wrold');
  await tab.tap('#other');
  await wait(800);
  assert.equal(kb().length, 0, 'a tap elsewhere is the owner moving on');

  // 2. Typing, then Enter sends (the box may lose focus as it empties): nothing to report.
  await tab.tap('#box');
  await tab.keyboard.type('hi');
  await tab.keyboard.press('Enter');
  await tab.evaluate(() => document.getElementById('box').blur());
  await wait(800);
  assert.equal(kb().length, 0, 'a send is not the keyboard closing by itself');

  // 3. Typing, then the page's own code takes the focus away with no tap: reported with the trail.
  await tab.tap('#box');
  await wait(1100); // past the send above
  await tab.keyboard.type('a catt');
  await tab.evaluate(() => setTimeout(function someCode() { document.getElementById('box').blur(); }, 1100));
  await wait(2000);
  assert.equal(kb().length, 1, 'the box losing focus by itself is reported once');
  const r = kb()[0];
  assert.equal(r.message, 'Message box lost the keyboard with no tap elsewhere');
  assert.match(r.detail.field, /textarea "Message Max"/);
  const trail = r.detail.trail.join('\n');
  assert.match(trail, /edit insertText "t"/, 'the edits before it are in the trail');
  assert.match(trail, /blur\(\) called by .*someCode/, 'who called blur is in the trail');
  assert.match(trail, /focus left the box/);

  // 4. The same thing again straight away is the same report (one per 5s, as for every error).
  await tab.tap('#box');
  await tab.keyboard.type('x');
  await tab.evaluate(() => document.getElementById('box').blur());
  await wait(800);
  assert.equal(kb().length, 1, 'a repeat within 5s is not sent again');

  // A computer (no touch screen): never watched.
  const desk = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const dtab = await desk.newPage();
  await dtab.goto(url);
  const before = kb().length;
  await dtab.click('#box');
  await dtab.keyboard.type('a catt');
  await dtab.evaluate(() => document.getElementById('box').blur());
  await wait(800);
  assert.equal(kb().length, before, 'a computer is not watched');
});
