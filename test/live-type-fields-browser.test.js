/* global document */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { pageField, hintText } from '../public/livetype.js';

// The live browser's type box sends text into the field tapped in the page, then goes on the way a
// person would. pageField runs inside that page and decides where: a form with more to fill moves to
// its next empty field (no key pressed), the last field or a field on its own gets Enter. Pressing
// Enter after pasting a card number into a payment form submitted it half-filled and the page wiped
// the number. Real Chrome, real forms; the text goes in with Input.insertText as the box sends it.

const PAGE = `<!doctype html><body>
<header><input id="search" aria-label="Search"></header>
<form id="card" novalidate>
  <label for="cn">Card number</label><input id="cn" autocomplete="cc-number">
  <label for="em">Expiry month</label><input id="em">
  <label for="ey">Expiry year</label><input id="ey" value="30">
  <label>Name on card <input id="nm"></label>
  <input id="trap" name="website" style="position:absolute;left:-9999px">
  <input type="hidden" name="token">
  <input id="off" disabled><input id="ro" readonly><input id="hid" style="display:none">
  <label for="cv">Card security code</label><input id="cv">
  <input id="keep" type="checkbox"><label for="keep">Remember me</label>
  <input id="ea" type="email" placeholder="Email address">
  <button>Continue</button>
</form>
<form id="single"><label for="otp">Code</label><input id="otp"></form>
<div id="login"><input id="user" aria-label="Username"><input id="pw" type="password" aria-label="Password"><button>Sign in</button></div>
<form id="auto"><input id="a1" aria-label="Sort code part 1" oninput="if (this.value.length === 2) a2.focus()"><input id="a2" aria-label="Sort code part 2"></form>
<form id="ta"><input id="t1" aria-label="Subject"><textarea id="t2" aria-label="Message"></textarea></form>
<iframe id="xf" src="data:text/html,<input id=inner aria-label=Card>"></iframe>
</body>`;

const run = (page, step) => page.evaluate(`(${pageField})(${JSON.stringify(step)})`);
const active = (page) => page.evaluate(() => document.activeElement.id);

// What the type box does on Send: remember the field, insert the text, ask where to go next.
async function send(page, text) {
  await run(page, 'mark');
  await page.keyboard.insertText(text);
  return run(page, 'next');
}

test('Send moves on through a form and presses Enter only at the end', { timeout: 60000 }, async (t) => {
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 412, height: 915 } });
  await page.setContent(PAGE);

  await page.focus('#cn');
  assert.deepEqual(await run(page, 'look'), { field: true, frame: false, label: 'Card number', password: false, next: 'Expiry month', enter: false });

  let r = await send(page, '4444333322221111');
  assert.equal(r.key, '', 'no key pressed: Enter would submit the half-filled form');
  assert.equal(r.moved, true);
  assert.equal(r.label, 'Expiry month');
  assert.equal(await active(page), 'em');
  assert.equal(await page.inputValue('#cn'), '4444333322221111');

  // A field already filled is skipped.
  r = await send(page, '12');
  assert.equal(await active(page), 'nm');
  assert.equal(r.label, 'Name on card', 'a label wrapping its field gives its own words');

  // Hidden, disabled, read-only, off-page and checkbox fields are never stopped at.
  await send(page, 'T WATTS');
  assert.equal(await active(page), 'cv');
  r = await send(page, '123');
  assert.equal(await active(page), 'ea');
  assert.equal(r.label, 'Email address', 'a placeholder stands in for a missing label');

  assert.equal((await run(page, 'look')).enter, true);
  r = await send(page, 'test@example.com');
  assert.equal(r.key, 'Enter', 'the last field submits');
  assert.equal(await active(page), 'ea');
});

test('a code, a search box and a login keep working as before', { timeout: 60000 }, async (t) => {
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 412, height: 915 } });
  await page.setContent(PAGE);

  await page.focus('#otp');
  assert.equal((await send(page, '123456')).key, 'Enter');

  await page.focus('#search');
  assert.equal((await send(page, 'roller banners')).key, 'Enter', 'a box with no form of its own gets Enter');

  // A login with no <form>: the fields around it still count.
  await page.focus('#user');
  let r = await send(page, 'tom');
  assert.equal(r.key, '');
  assert.equal(await active(page), 'pw');
  assert.equal(r.password, true, 'the box hides what is typed next');
  assert.deepEqual(await run(page, 'look'), { field: true, frame: false, label: 'Password', password: true, next: '', enter: true });
  r = await send(page, 'secret');
  assert.equal(r.key, 'Enter');
});

test('the page moving on by itself, text boxes, other sites\' frames and no field', { timeout: 60000 }, async (t) => {
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 412, height: 915 } });
  await page.setContent(PAGE);

  // The page jumps to the next box itself: leave focus where it put it.
  await page.focus('#a1');
  let r = await send(page, '20');
  assert.deepEqual([r.key, await active(page)], ['', 'a2']);
  assert.equal((await send(page, '00')).key, 'Enter');

  // A text area never gets Enter (it would only add a new line).
  await page.focus('#t1');
  await send(page, 'Hello');
  assert.equal(await active(page), 't2');
  assert.equal((await send(page, 'Line one')).key, '');
  assert.equal(await page.inputValue('#t2'), 'Line one');

  // A card field embedded from another site can't be read: Tab, which never submits.
  await page.frameLocator('#xf').locator('#inner').focus();
  assert.equal((await run(page, 'look')).frame, true);
  assert.equal((await send(page, '4444')).key, 'Tab');

  // Nothing focused: Enter as before.
  await page.evaluate(() => document.activeElement.blur());
  assert.equal((await run(page, 'look')).field, false);
  assert.equal((await run(page, 'next')).key, 'Enter');
});

test('the line under the box says where the text goes and what Send does next', () => {
  assert.equal(hintText(null), 'Tap a field in the browser, then type or paste here.');
  assert.equal(hintText({ field: false }), 'Tap a field in the browser first, then type or paste here.');
  assert.equal(hintText({ field: true, label: 'Card number', next: 'Expiry month' }), 'Goes into \u201cCard number\u201d. Send then moves to \u201cExpiry month\u201d.');
  assert.equal(hintText({ field: true, label: 'Code', enter: true }), 'Goes into \u201cCode\u201d. Send then presses Enter.');
  assert.equal(hintText({ field: true, label: '' }), 'Goes into the field you tapped.');
  assert.equal(hintText({ field: false, frame: true }), 'Goes into the field you tapped. Send then moves on with Tab.');
});
