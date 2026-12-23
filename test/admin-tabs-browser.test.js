/* global document, window, requestAnimationFrame */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { adminShell } from '../src/views.js';

// Admin settings' tabs. On a phone they are one row that scrolls sideways, and the chosen tab used to
// sit past the right edge (Connections showed as "Co"). On a computer equal widths cut "Time and
// language" short once Teams made nine. Real stylesheet, script and markup.
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const css = fs.readFileSync(path.join(root, 'public/app.css'), 'utf8');
const fitJs = fs.readFileSync(path.join(root, 'public/tabsfit.js'), 'utf8');
const KEYS = ['people', 'teams', 'agents', 'new-tasks', 'connections', 'keys', 'ai-accounts', 'general', 'estimates'];

test('admin tabs: the chosen one is in view on a phone, and none is cut short on a computer', { timeout: 120000 }, async (t) => {
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const open = async (key) => {
    await page.setContent(`<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>${css}</style></head><body><main class="col-wide" style="padding: 0 16px">${adminShell(key, '')}</main></body></html>`);
    await page.addScriptTag({ type: 'module', content: `${fitJs}\ninitTabsFit(); window.fitReady = true;` });
    await page.waitForFunction(() => window.fitReady);
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => done())))));
  };
  const faults = [];
  for (const width of [320, 390, 430]) {
    await page.setViewportSize({ width, height: 844 });
    let seen = 0;
    for (const key of KEYS) {
      await open(key);
      const r = await page.evaluate(() => {
        const row = document.querySelector('.admin-tabs').getBoundingClientRect();
        const tab = document.querySelector('.admin-tabs .tab[aria-selected="true"]');
        if (!tab) return null;
        const b = tab.getBoundingClientRect();
        return { name: tab.textContent, left: b.left - row.left, right: row.left + row.width * 0.88 - b.right }; // the last 12% fades out
      });
      if (!r) continue;
      seen += 1;
      if (r.left < -0.5 || r.right < -0.5) faults.push(`${width}px ${r.name}: ${Math.round(r.left)} left, ${Math.round(r.right)} right`);
    }
    assert.ok(seen >= 8, `only ${seen} tabs were checked`);
  }
  assert.deepEqual(faults, [], 'the chosen tab is whole and clear of the fade');

  // A row someone scrolled stays put when the page redraws.
  await open('connections');
  await page.evaluate(() => { document.querySelector('.admin-tabs').scrollLeft = 0; document.querySelector('.admin-tabs .tab-l').append(' '); });
  await page.waitForTimeout(100);
  assert.equal(await page.evaluate(() => document.querySelector('.admin-tabs').scrollLeft), 0);

  await open('connections');
  const cut = [];
  for (let width = 700; width <= 1600; width += 50) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(60);
    const names = await page.evaluate(() => [...document.querySelectorAll('.admin-tabs .tab')].filter((tb) => {
      const row = document.querySelector('.admin-tabs').getBoundingClientRect();
      const l = tb.querySelector('.tab-l');
      return l.scrollWidth > l.clientWidth + 1 || tb.getBoundingClientRect().right > row.right + 0.5;
    }).map((tb) => tb.textContent));
    if (names.length) cut.push(`${width}px: ${names.join(', ')}`);
  }
  assert.deepEqual(cut, [], 'every tab whole at every width');
});
