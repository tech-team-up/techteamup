/* global document, window, requestAnimationFrame */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { INBOX_TABS, TAB_LABELS } from '../src/views.js';

// The tasks' status tabs are one row at every width: a phone, the list column beside a task on a
// computer, that column dragged narrow. They went to two rows twice: once a sixth tab came, and again
// with a seventh, when two rows were made to stay instead of the tabs being cut back. So this takes the
// app's own list of tabs: one more that doesn't fit fails here. Real stylesheet and page scripts, long
// counts and the Done dot, before the script runs, after it, and through live refreshes.
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const css = read('public/app.css');
const COUNTS = { needs_you: 99, working: 138, waiting: 256, done: 98140, upcoming: 1378 };
const tab = (s, i, n) => `<a class="tab tab-${s}${s === 'done' ? ' has-unread' : ''}" role="tab" href="#" data-tab="${s}" aria-selected="${i === 0}"><span class="tab-l" data-l="${TAB_LABELS[s]}">${TAB_LABELS[s]}</span><span class="tab-n">${n.toLocaleString('en-GB')}</span></a>`;
const row = (few) => `<div class="tabs-fit" id="w"><nav class="tabs status-tabs" role="tablist">${INBOX_TABS.map((s, i) => tab(s, i, few ? 1 : COUNTS[s] ?? 999)).join('')}</nav></div>`;

test('the status tabs sit on one row at every width, every tab whole, through live refreshes', { timeout: 120000 }, async (t) => {
  assert.match(read('src/views.js'), /class="tabs status-tabs"/, 'the class the row is kept by');
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const faults = [];
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const page = await browser.newPage({ viewport });
    await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body><main class="col-list" id="list">${row()}</main></body></html>`);
    const look = (w) => page.evaluate(async (px) => {
      const box = document.getElementById('w');
      box.style.width = `${px}px`;
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      const r = box.querySelector('.tabs');
      const edge = r.getBoundingClientRect();
      const tabs = [...r.children];
      const cut = tabs.filter((x) => {
        const b = x.getBoundingClientRect();
        const n = x.querySelector('.tab-n').getBoundingClientRect();
        const l = x.querySelector('.tab-l');
        return b.right > edge.right + 0.5 || b.left < edge.left - 0.5 || n.right > b.right + 0.5 || n.left < b.left - 0.5 || l.scrollWidth > l.clientWidth + 1;
      }).map((x) => x.dataset.tab);
      return { rows: new Set(tabs.map((x) => Math.round(x.getBoundingClientRect().top))).size, over: r.scrollWidth - r.clientWidth, cut };
    }, w);
    const sweep = async (when) => {
      for (let w = 270; w <= 620; w += 5) {
        const r = await look(w);
        if (r.rows !== 1 || r.over > 1 || r.cut.length) faults.push(`${viewport.width} screen, ${w}px ${when}: ${JSON.stringify(r)}`);
      }
    };
    await sweep('before the script');
    await page.addScriptTag({ type: 'module', content: `${read('public/tabsfit.js')}\n${read('public/morph.js')}\ninitTabsFit(); window.morph = morph; window.fitReady = true;` });
    await page.waitForFunction(() => window.fitReady);
    await sweep('with the script');
    await page.evaluate((html) => window.morph(document.getElementById('list'), html), row(true));
    await sweep('after a refresh with short counts');
    await page.evaluate((html) => window.morph(document.getElementById('list'), html), row());
    await sweep('after a refresh with long counts');
    await page.close();
  }
  assert.deepEqual(faults, []);
});
