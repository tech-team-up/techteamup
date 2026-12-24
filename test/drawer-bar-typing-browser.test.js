/* global document, innerHeight, getComputedStyle */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { pageSettled, quiet, setup } from './helpers.js';

// On a phone with a card folded to its bar, the bar keeps to the foot of the task's header so the
// keyboard can't push it away. The live browser's type box sits in that same header, above the bar:
// once the keyboard came up the header shrank and the bar was drawn over the box, hiding what was
// typed and the Send button. While a box in the header has focus the bar now stays in its place in
// the flow, and the box with its line underneath is brought into view. Real app and stylesheet, Chrome
// at a full phone screen (448 and 360 wide), then the keyboard's height taken off.

const CHROME = '/usr/bin/google-chrome';
const LIVE = 'https://www.browserbase.com/devtools-fullscreen/inspector.html?wss=connect.euc1.browserbase.com/debug/s1/devtools/page/P1?t=tok&debug=true';
const PHONE = { viewport: { width: 448, height: 998 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (Linux; Android 15; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36' };

const onTop = (page, sel) =>
  page.evaluate((s) => {
    const el = document.querySelector(s);
    const b = el.getBoundingClientRect();
    if (!b.width || b.bottom <= 0 || b.top >= innerHeight) return `off screen (${Math.round(b.top)}-${Math.round(b.bottom)})`;
    const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
    return hit && (hit === el || el.contains(hit)) ? 'ok' : `under ${hit?.className || hit?.tagName}`;
  }, sel);

const inView = (page, sel) =>
  page.evaluate((s) => {
    const el = document.querySelector(s).getBoundingClientRect();
    const box = document.querySelector('.task-top').getBoundingClientRect();
    return el.top >= box.top - 1 && el.bottom <= Math.min(box.bottom, innerHeight) + 1 ? 'ok' : `${Math.round(el.top)}-${Math.round(el.bottom)} outside ${Math.round(box.top)}-${Math.round(box.bottom)}`;
  }, sel);

for (const [w, h] of [[448, 998], [360, 640]]) test(`typing in the live browser box with the keyboard up (${w}px): the folded card bar never covers the box`, { timeout: 120000, skip: !fs.existsSync(CHROME) && 'no Chrome' }, async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const tk = await ctx.tasks.create({ brand: 'SC', title: 'Pay the licence fee on the supplier page', brief: 'b', request: 'Please sort this out.', start: false });
  ctx.tasks.update(tk.ref, { status: 'needs_you', needs: 'Paste the card details into the browser below, then tap Done.', context: 'The form is open on the payment page.', options: ['Done', "Can't do it"], browser: LIVE });

  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  t.after(() => browser.close());
  const page = await (await browser.newContext({ ...PHONE, viewport: { width: w, height: h }, serviceWorkers: 'block' })).newPage();
  await page.route('https://www.browserbase.com/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<p>live view</p>' }));
  await page.goto(`${base}/t/${tk.ref}`, { waitUntil: 'networkidle' });
  await pageSettled(page);
  if (await page.evaluate(() => document.querySelector('.task').classList.contains('drawer-open'))) await page.tap('.drawer-foot > .drawer-close');
  await pageSettled(page);
  assert.equal(await onTop(page, '.task-top .drawer-bar'), 'ok', 'folded bar on screen');
  await page.tap('.lb-type input');
  await page.keyboard.type('4111 1111 1111 1111');
  // The keyboard comes up: Chrome resizes the page (interactive-widget=resizes-content).
  await page.setViewportSize({ width: w, height: Math.round(h * 0.52) });
  await page.waitForTimeout(400);
  assert.equal(await page.evaluate(() => document.activeElement?.name), 'lbt', 'still typing in the box');
  assert.equal(await onTop(page, '.lb-type input'), 'ok', 'the box being typed in is not covered');
  assert.equal(await onTop(page, '.lb-type button[type=submit]'), 'ok', 'its Send button is not covered');
  assert.equal(await inView(page, '.lb-type'), 'ok', 'the whole box, with the line saying where the text goes, is in view');
  // Done typing: the bar keeps to the header's foot again.
  await page.evaluate(() => document.activeElement.blur());
  await page.waitForTimeout(200);
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.task-top .decide-box[data-drawer-key]')).position), 'sticky', 'the bar sticks again once the box loses focus');
});
