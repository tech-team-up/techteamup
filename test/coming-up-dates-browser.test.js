/* global document */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { shortLabel } from '../src/views.js';

// The Coming up date column had a fixed width that fitted "Mon 4 Jan 10:00". A date in another year also
// carries the year, so from late December "Mon 4 Jan 2027 10:00" ran into the title beside it, and on a
// phone every such date did. Real stylesheet, the row markup views.js writes, every list width from a
// small phone to a wide column: the date clear of the title, titles lined up, nothing past the list.
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const css = fs.readFileSync(path.join(root, 'public/app.css'), 'utf8');
const ROWS = [['Today', '09:00'], ['Mon 4 Jan 2027', ''], ['Wed 30 Sept 2027', '10:00'], ['Sat 13 Feb', '08:30']];
const row = ([d, tm]) => `<a class="row ov-c" href="#"><span class="ov-when"><span class="ov-d">${d}</span>${tm ? `<span class="ov-tm">${tm}</span>` : ''}</span><span class="row-body"><span class="row-title">Counterboard swap: our food safety training link</span></span>${tm ? '<span class="ov-rt"><svg viewBox="0 0 24 24"></svg></span>' : ''}</a>`;

test('Coming up: a date with its year and time never runs into the title, at any list width', { timeout: 120000 }, async (t) => {
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const faults = [];
  for (const [screen, from, to] of [[412, 290, 412], [1440, 290, 900]]) {
    const page = await browser.newPage({ viewport: { width: screen, height: 900 } });
    await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body><div id="w"><div class="rows">${ROWS.map(row).join('')}</div></div></body></html>`);
    for (let w = from; w <= to; w += 10) {
      const r = await page.evaluate((px) => {
        document.getElementById('w').style.width = `${px}px`;
        const list = document.querySelector('.rows');
        const rows = [...document.querySelectorAll('.ov-c')].map((el) => {
          const text = document.createRange();
          text.selectNodeContents(el.querySelector('.ov-when'));
          const title = el.querySelector('.row-title').getBoundingClientRect();
          return { gap: title.left - text.getBoundingClientRect().right, x: Math.round(title.left), width: title.width };
        });
        return { gap: Math.min(...rows.map((x) => x.gap)), title: Math.min(...rows.map((x) => x.width)), starts: new Set(rows.map((x) => x.x)).size, over: list.scrollWidth - list.clientWidth };
      }, w);
      if (r.gap < 8 || r.title < 80 || r.starts !== 1 || r.over > 0) faults.push(`screen ${screen}, list ${w}px: ${JSON.stringify(r)}`);
    }
    await page.close();
  }
  assert.deepEqual(faults, []);
});

test('Coming up: a task ref dropped from a routine name leaves no stray comma or empty brackets', () => {
  assert.equal(shortLabel('Send the invoices (7 Jan 2027, ABC-12)'), 'Send the invoices (7 Jan 2027)');
  assert.equal(shortLabel('Send the invoices (ABC-12, 7 Jan 2027)'), 'Send the invoices (7 Jan 2027)');
  assert.equal(shortLabel('Send the invoices (7 Jan, ABC-12, Sam)'), 'Send the invoices (7 Jan, Sam)');
  assert.equal(shortLabel('ABC-12: check replies (ABC-13)'), 'Check replies');
  assert.equal(shortLabel('Check replies, then call Sam (10:00)'), 'Check replies, then call Sam (10:00)');
});
