/* global document, window, requestAnimationFrame */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { INBOX_TABS, TAB_LABELS } from '../src/views.js';

// The inbox status tabs used to get smaller by SCREEN width, so the desktop list column (317px
// of tabs at 1100px wide, or narrower when dragged) cut off its last tab at any screen width
// from 1100px, and on 320-330px phones too (113 of 360 widths). They now size by
// their own row (.tabs-fit container queries) and go to two rows of three whenever that still
// doesn't fit (public/tabsfit.js), so a count growing a digit can't cut a tab either. Real
// stylesheet, the inbox tab markup with long counts and the Done dot, every row width from 260
// to 560px: every tab whole, nothing past the row.
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const css = fs.readFileSync(path.join(root, 'public/app.css'), 'utf8');
const fitJs = fs.readFileSync(path.join(root, 'public/tabsfit.js'), 'utf8');
const TABS = [['needs_you', 'Needs you', 99], ['working', 'Working', 19], ['waiting', 'Waiting', 138], ['done', 'Done', 40140], ['upcoming', 'Upcoming', 125], ['runs', 'Runs', 19]];
const tab = ([s, label, n], i) => `<a class="tab tab-${s}${s === 'done' ? ' has-unread' : ''}" role="tab" href="#" data-tab="${s}" aria-selected="${i === 0}"><span class="tab-l" data-l="${label}">${label}</span><span class="tab-n">${n}</span></a>`;
const html = `<div class="tabs-fit" id="w"><nav class="tabs" role="tablist">${TABS.map(tab).join('')}</nav></div>`;

test('inbox status tabs: every tab whole at every row width, phone or desktop list column', { timeout: 120000 }, async (t) => {
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body><main class="col-list">${html}</main></body></html>`);
  await page.addScriptTag({ type: 'module', content: `${fitJs}\ninitTabsFit(); window.fitReady = true;` });
  await page.waitForFunction(() => window.fitReady);
  const faults = [];
  for (let w = 260; w <= 560; w += 2) {
    await page.evaluate((px) => {
      const wrap = document.getElementById('w');
      wrap.style.width = `${px}px`;
      return new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));
    }, w);
    const r = await page.evaluate(() => {
      const wrap = document.getElementById('w');
      const row = wrap.querySelector('.tabs');
      const box = row.getBoundingClientRect();
      const cut = [...row.querySelectorAll('.tab')].filter((tb) => {
        const b = tb.getBoundingClientRect();
        const l = tb.querySelector('.tab-l');
        return b.right > box.right + 0.5 || b.left < box.left - 0.5 || l.scrollWidth > l.clientWidth + 1;
      }).map((tb) => tb.dataset.tab);
      return { over: row.scrollWidth - row.clientWidth, cut };
    });
    if (r.over > 1 || r.cut.length) faults.push(`${w}px: ${r.over}px over, cut ${r.cut.join(',')}`);
  }
  assert.deepEqual(faults, []);
  // A live refresh that grows a count re-checks the row without a resize.
  await page.evaluate(() => { document.getElementById('w').style.width = '420px'; });
  await page.waitForTimeout(100);
  assert.equal(await page.evaluate(() => document.querySelector('.tabs').dataset.fit), undefined, 'one row at 420px');
  await page.evaluate(() => { document.querySelector('.tab-done .tab-n').textContent = '1401400000'; });
  await page.waitForFunction(() => document.querySelector('.tabs').dataset.fit === 'wrap');
  assert.equal(await page.evaluate(() => { const r = document.querySelector('.tabs'); return r.scrollWidth - r.clientWidth; }), 0, 'two rows, nothing past the row');
  console.log(JSON.stringify({ proof: 'all six tabs whole at every row width 260-560px' }));
});

// All open made seven tabs, about 440px of them, so every phone needs two rows. A live refresh wiped the
// mark that says so (morph.js), and with no count changed nothing put it back: the row went to one that
// scrolls sideways until a count next changed, then back to two, over and over.
// The app's own list of tabs, so a new one is checked here from the day it is added.
const COUNTS = { needs_you: 99, working: 19, waiting: 138, open: 256, done: 40140, upcoming: 378, runs: 19 };
const SEVEN = INBOX_TABS.map((s) => [s, TAB_LABELS[s], COUNTS[s] ?? 999]);
const row = (tabs) => `<div class="tabs-fit" id="w"><nav class="tabs" role="tablist">${tabs.map(tab).join('')}</nav></div>`;
const morphJs = fs.readFileSync(path.join(root, 'public/morph.js'), 'utf8');

test('seven status tabs keep their rows through live refreshes', { timeout: 120000 }, async (t) => {
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const open = async (tabs, width) => {
    await page.goto('about:blank');
    await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body><main id="list">${row(tabs)}</main></body></html>`);
    await page.evaluate((px) => { document.getElementById('w').style.width = `${px}px`; }, width);
  };
  const look = () => page.evaluate(async () => {
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    const r = document.querySelector('.tabs');
    const tops = new Set([...r.children].map((x) => Math.round(x.getBoundingClientRect().top)));
    const cut = [...r.querySelectorAll('.tab-l')].some((l) => l.scrollWidth > l.clientWidth + 1);
    return { rows: tops.size, over: r.scrollWidth - r.clientWidth, cut };
  });
  const start = () => page.addScriptTag({ type: 'module', content: `${fitJs}\n${morphJs}\ninitTabsFit(); window.morph = morph; window.fitReady = true;` }).then(() => page.waitForFunction(() => window.fitReady));
  const refresh = (tabs) => page.evaluate((html) => window.morph(document.getElementById('list'), html), row(tabs));
  const two = { rows: 2, over: 0, cut: false };

  // Two rows from the first paint, before any script has run, at every phone width.
  for (let w = 290; w <= 480; w += 10) {
    await open(SEVEN, w);
    assert.deepEqual(await look(), two, `${w}px before the script`);
  }
  // Wider than the stylesheet decides for, with counts that do not fit: the measured mark is kept too.
  const big = SEVEN.map(([s, l, n]) => [s, l, s === 'done' ? '1,401,400,000' : n]);
  for (const [tabs, w] of [[SEVEN, 416], [SEVEN, 380], [big, 490], [TABS.map(([s, l, n]) => [s, l, n * 1000]), 420]]) {
    await open(tabs, w);
    await start();
    assert.deepEqual(await look(), two, `${w}px at the start`);
    await refresh(tabs); // nothing changed in the tabs
    assert.deepEqual(await look(), two, `${w}px after a refresh that changed nothing`);
    await refresh(tabs.map(([s, l]) => [s, l, 1])); // every count shorter: still the same rows
    assert.deepEqual(await look(), two, `${w}px after the counts got shorter`);
  }
  // Room for one row again: one row.
  await page.evaluate(() => { document.getElementById('w').style.width = '700px'; });
  await page.waitForFunction(() => new Set([...document.querySelectorAll('.tab')].map((x) => Math.round(x.getBoundingClientRect().top))).size === 1);
});
