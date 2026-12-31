/* global document, window, getComputedStyle */
// Admin settings > Logo and colours as somebody uses it, on a computer and a phone: the preview follows the
// colour before it is saved, a refused file says why, and the logo fits everywhere it goes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { removeLogo, saveColours } from '../src/branding.js';
import { pageReady, quiet, setup } from './helpers.js';

const WIDE = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 520 100"><circle cx="50" cy="50" r="46" fill="#f58220"/><rect x="120" y="30" width="380" height="40" fill="#0b2545"/></svg>');
const SQUARE = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect x="5" y="5" width="90" height="90" rx="12" fill="#2e7d32"/></svg>');
const RED = 'rgb(200, 16, 46)';
const DEVICES = [
  ['computer', { viewport: { width: 1280, height: 800 } }],
  ['phone', { viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true }],
];

test('a logo and colours, picked and saved', { timeout: 120000 }, async (t) => {
  const ctx = setup();
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  const plain = () => {
    removeLogo(ctx.db);
    saveColours(ctx.db, {});
  };
  t.after(async () => {
    await browser.close();
    server.closeAllConnections();
    server.close();
    ctx.tasks.stop();
    plain();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const faults = [];
  for (const [device, options] of DEVICES) {
    plain();
    const page = await browser.newPage({ ...options, colorScheme: 'light', serviceWorkers: 'block' });
    page.on('pageerror', (e) => faults.push(`${device}: ${e.message}`));
    const go = async (path) => {
      await page.goto(`${base}${path}`);
      await pageReady(page);
      const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(over <= 0, `${device}, ${path}: nothing runs off the side`);
    };
    const fill = (sel) => page.$eval(sel, (b) => getComputedStyle(b).backgroundColor);
    const save = '#colours .set-acts .btn.primary';
    await go('/admin/look');

    const swatches = () => page.$$eval('[data-look-pick]', (l) => l.map((x) => x.value));
    assert.deepEqual(await swatches(), ['#06748a', '#06748a'], 'nothing picked: each swatch is the colour its hint names');
    await page.fill('[name=main]', 'c8102e');
    assert.deepEqual(await swatches(), ['#c8102e', '#c8102e']);
    assert.equal(await fill('.in-light .btn.primary'), RED, 'the preview before saving');
    assert.equal(await page.inputValue('[data-look-pick=main]'), '#c8102e');
    assert.notEqual(await fill(save), RED, 'the app itself waits for Save');
    await page.fill('[name=main]', '');
    assert.equal(await fill('.in-light .btn.primary'), 'rgb(6, 116, 138)', "back to TechTeamUp's when it is cleared");
    await page.fill('[name=main]', '#c8102e');
    await Promise.all([page.waitForURL(/saved=1/), page.click(save)]);
    assert.equal(await fill(save), RED);

    await pageReady(page);
    await page.setInputFiles('[data-look-file]', { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
    await page.waitForSelector('[data-look-err]:not([hidden])');
    assert.match(await page.textContent('[data-look-err]'), /SVG, PNG, JPG or WebP/);

    for (const [shape, file] of [['wide', WIDE], ['square', SQUARE]]) {
      await go('/admin/look');
      await Promise.all([page.waitForURL(/saved=logo/), page.setInputFiles('[data-look-file]', { name: 'logo.svg', mimeType: 'image/svg+xml', buffer: file })]);
      await page.waitForFunction(() => document.querySelectorAll('.look-shown img').length === 2 && [...document.images].every((i) => i.complete));
      await go('/');
      const bar = device === 'phone' ? '.top' : '.side-top';
      await page.waitForFunction((b) => document.querySelector(`${b} .own-logo img`)?.naturalWidth > 0, bar);
      const seen = await page.evaluate((b) => {
        const img = document.querySelector(`${b} .own-logo img`);
        const r = img.getBoundingClientRect();
        const beside = [...document.querySelectorAll(`${b} .side-toggle, ${b} .top-actions > *`)].filter((e) => e.offsetParent).map((e) => e.getBoundingClientRect().left);
        return { w: r.width, h: r.height, stretch: r.width / r.height / (img.naturalWidth / img.naturalHeight), clear: Math.min(...beside) - r.right, words: document.querySelectorAll('.logo .word').length };
      }, bar);
      const at = `${device}, ${shape}: ${JSON.stringify(seen)}`;
      assert.ok(seen.h >= 14 && seen.w >= 26, `big enough to see (${at})`);
      assert.ok(Math.abs(seen.stretch - 1) < 0.06, `not stretched (${at})`);
      assert.ok(seen.clear >= 0, `clear of the buttons beside it (${at})`);
      assert.equal(seen.words, 0);
      if (device === 'phone') continue;
      await page.click('[data-side-toggle]');
      assert.equal(await page.isVisible('.side .own-logo'), shape === 'square', 'folded: only a logo that reads at that size');
      await page.click('[data-side-toggle]');
    }
    await page.close();
  }
  assert.deepEqual(faults, []);
});
