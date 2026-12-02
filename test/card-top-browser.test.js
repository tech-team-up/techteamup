/* global document */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { needsCard, reviewCard } from '../src/views.js';

// On a phone, an inbox card whose tags wrap must never let a tag run into the
// "1 worker running" line or the time, and that line is never cut short. Real stylesheet, real
// card markup, every phone width from 320 to 440px, cards with one to five tags.
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const css = fs.readFileSync(path.join(root, 'public/app.css'), 'utf8');

const tag = (name, kind, slug = name.toLowerCase().replace(/\W+/g, '-')) => ({ name, kind, slug });
const SETS = [
  [tag('Systems', 'brand')],
  [tag('Harbour Coffee Co', 'brand'), tag('Finance', 'work')],
  [tag('Harbour Coffee Co', 'brand'), tag('Finance', 'work'), tag('Recruitment', 'work')],
  [tag('Acme Supplies', 'brand'), tag('App build', 'work'), tag('CRM', 'work'), tag('Harbour Coffee Co', 'brand'), tag('Finance', 'work')],
];
const base = (i, extra) => ({ ref: `SYS-${i}`, title: 'Short-term funding for cafe staff wages until the venue pays us', status: 'needs_you', needs: 'Reply with the code', priority: 'normal', updated_at: Date.now() - 240000, seen_at: Date.now(), recent_files: '[]', ...extra });
const cards = [];
SETS.forEach((tags, i) => {
  cards.push(needsCard(base(i, { tags }), []));
  cards.push(needsCard(base(i + 10, { tags, workers_running: 1 }), []));
  cards.push(needsCard(base(i + 20, { tags, workers_running: 2, workers_attention: 1, project: { name: 'Fair 2026', slug: 'fair-2026' } }), []));
  cards.push(reviewCard(base(i + 30, { tags, status: 'review' })));
});

const CHROME = '/usr/bin/google-chrome';

test('inbox card header: tags never touch the worker line or the time, and the time stays top right, at phone widths', { timeout: 120000 }, async (t) => {
  const browser = await chromium.launch({ executablePath: CHROME });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 412, height: 900 } });
  await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body><main style="padding:0 12px">${cards.join('\n')}</main></body></html>`);
  const faults = [];
  for (let w = 320; w <= 440; w += 4) {
    await page.setViewportSize({ width: w, height: 900 });
    const found = await page.evaluate(() => {
      const r = (el) => el.getBoundingClientRect();
      const out = [];
      document.querySelectorAll('.card-top').forEach((top, n) => {
        const box = r(top);
        const tags = [...top.querySelectorAll('.tag, .prio-b')].map((el) => ({ text: el.textContent, ...r(el).toJSON() }));
        const metas = [...top.querySelectorAll('.card-brand, .card-time')].map((el) => ({ text: el.textContent, ...r(el).toJSON(), cut: el.scrollWidth > el.clientWidth + 1 }));
        for (const m of metas) {
          if (m.cut) out.push(`card ${n}: "${m.text}" is cut short`);
          if (m.right > box.right + 0.5) out.push(`card ${n}: "${m.text}" runs past the card`);
          for (const g of tags) if (hit(g, m)) out.push(`card ${n}: tag "${g.text}" touches "${m.text}"`);
        }
        for (const g of tags) if (g.right > box.right + 0.5) out.push(`card ${n}: tag "${g.text}" runs past the card`);
        // "+N" is never left alone at the start of a row: it stays beside the last tag shown.
        const more = top.querySelector('.tag.more');
        if (more && Math.abs(r(more).top - r(more.previousElementSibling).top) > 3) out.push(`card ${n}: "${more.textContent}" is alone on a row`);
        // The time stays on the first row, beside the first tag, never alone on a row below.
        const time = top.querySelector('.card-time');
        if (tags.length && Math.abs(r(time).top + r(time).height / 2 - (tags[0].top + tags[0].height / 2)) > 3) out.push(`card ${n}: the time is not on the first row`);
      });
      return out;
      function hit(a, b) { return a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5; }
    });
    for (const f of found) faults.push(`${w}px: ${f}`);
  }
  assert.deepEqual(faults, []);
});
