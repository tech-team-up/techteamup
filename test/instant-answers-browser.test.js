/* global document, window, getComputedStyle, MutationObserver */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { quiet, setup } from './helpers.js';

// Straight after an answer the owner sees what happens now, at the top of the screen,
// readable in light and dark, inside the screen at phone widths, and gone after a few seconds.
const CHROME = '/usr/bin/google-chrome';

test('an armed answer shows "On it: ..." at once; an unarmed one says who it went to', { timeout: 120000 }, async (t) => {
  const ctx = setup();
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const raise = (body) => fetch(`${base}/api/urgent`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer secret' }, body: JSON.stringify({ wait_s: 0, from: 'Max', ...body }) }).then((r) => r.json());
  const task = await ctx.tasks.create({ brand: 'SC', title: 'Harbour Coffee call test', brief: 'b', start: false });
  const browser = await chromium.launch({ executablePath: CHROME });
  t.after(() => browser.close());
  for (const scheme of ['light', 'dark']) {
    for (const width of [360, 412]) {
      const armed = await raise({ ref: task.ref, kind: 'confirm', question: 'OK to ring you now for the call test?', options: ['Ring me', 'Not now'], doing: { 'Ring me': 'Ringing you now' } });
      const page = await browser.newPage({ viewport: { width, height: 780 }, colorScheme: scheme });
      await page.addInitScript(() => localStorage.setItem('theme', 'system')); // follows the scheme set here
      await page.goto(`${base}/?u=${armed.id}`);
      // Timed in the page, from the tap to the toast on screen, as the owner sees it: timing from
      // here also counted Playwright's own click checks, which a loaded host stretched.
      await page.evaluate(() => {
        window.__ack = {};
        document.addEventListener('click', (e) => e.target.closest?.('.u-answer button') && (window.__ack.tap ??= performance.now()), { capture: true });
        new MutationObserver(() => document.querySelector('.u-toast:not([hidden])') && (window.__ack.shown ??= performance.now())).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden'] });
      });
      await page.click(`#u-${armed.id} button[value="Ring me"]`);
      await page.waitForSelector('.u-toast:not([hidden])', { timeout: 10000 });
      const ack = await page.evaluate(() => window.__ack);
      assert.ok(ack.tap != null && ack.shown != null, `the tap and the toast were both seen (${JSON.stringify(ack)})`);
      const shownIn = Math.round(ack.shown - ack.tap);
      const m = await page.evaluate(() => {
        const el = document.querySelector('.u-toast');
        const b = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return { text: el.textContent, left: b.left, right: b.right, top: b.top, vw: window.innerWidth, fg: cs.color, bg: cs.backgroundColor, overflow: el.scrollWidth > el.clientWidth };
      });
      assert.equal(m.text, 'On it: Ringing you now');
      assert.ok(shownIn < 1500, `shown ${shownIn} ms after the tap`);
      assert.ok(m.left >= 0 && m.right <= m.vw && m.top >= 0 && m.top < 40 && !m.overflow, `inside the screen at the top (${scheme} ${width}: ${JSON.stringify(m)})`);
      assert.notEqual(m.fg, m.bg, 'readable');
      if (scheme === 'dark' && width === 412) await page.screenshot({ path: process.env.TOAST_SHOT || '/tmp/toast.png' });
      await page.waitForSelector('.u-toast', { state: 'hidden', timeout: 15000 });
      const n = await page.evaluate(() => document.querySelector('#tab-needs_you .tab-n')?.textContent ?? '0');
      assert.equal(n, '0', 'the Needs you count has caught up with the answer');
      await page.close();
    }
  }
  const plain = await raise({ ref: task.ref, kind: 'confirm', question: 'Did the call come through?', options: ['Yes', 'No'] });
  const page = await browser.newPage({ viewport: { width: 412, height: 780 } });
  await page.goto(`${base}/?u=${plain.id}`);
  await page.click(`#u-${plain.id} button[value="Yes"]`);
  await page.waitForSelector('.u-toast:not([hidden])', { timeout: 2000 });
  assert.equal(await page.textContent('.u-toast'), 'Sent to Max');
});
