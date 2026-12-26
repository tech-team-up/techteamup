/* global document, Range, getComputedStyle */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { runsHtml, runGroupPage, taskRow } from '../src/views.js';

// On Runs and limits the grey line under a running card ("Not tied to a task · started 4m
// ago · 6 sessions · $0.38 so far") was set never to wrap, so a long one ran on under the Running
// pill and "so far" was hidden behind it. The line now wraps inside its own column, between its
// pieces only (never "6 / sessions"). This renders
// the real stylesheet and the real row markup (Running now, Used, waiting in line, a run group, and
// task rows with workers, cost and line arrows) with long lines, at every desktop list-column
// width and every phone width, and checks no word of a row's text sits under anything on its
// right (pill, amount, buttons) or past the row's text column.
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const css = fs.readFileSync(path.join(root, 'public/app.css'), 'utf8');
const now = Date.now();
const runs = runsHtml(
  {
    period: 'today',
    live: [
      { href: '/run/a', title: 'Step labels (this app)', kind: 'Not tied to a task', started: now / 1000 - 240, n: 6, cost: 0.38 },
      { href: '/run/b', title: 'Harbour Coffee calls work with Bluetooth headphones', kind: 'Task', agent: 'Ash', started: now / 1000 - 360, n: 12, cost: 1234.56 },
      { href: '/run/c', title: 'Short', kind: 'Routine run', started: now / 1000 - 30, n: 1, cost: 0 },
    ],
    used: [{ href: '/u/a', title: 'Group link repo from all competitor research', kind: 'Not tied to a task', agent: 'Ash', runs: 123, tokens: 98765432, cost: 4321.09 }],
    total: { cost: 1, tokens: 1 },
    accounts: [],
    slots: { limit: 12, used: 12, allowance: null, waiting: [{ ref: 'SYS-9', title: 'Harbour Coffee feedback 25: error with collection not found for share link', href: '/t/SYS-9', position: 2, priorityLabel: 'Normal', owner: true, since: now - 3600000, cost: 12.34, claudeOut: true }] },
  },
  { nowMs: now },
);
const group = runGroupPage({ title: 'Telegram chats', runs: [{ session_id: 'x', agent: 'main', title: 'A long running Telegram chat about the Harbour Coffee release and the Bluetooth headphones', started_at: now / 1000 - 600, last_active: now / 1000, tree_tokens: 123456789, tree_cost: 9 }], nowMs: now });
const task = (id, extra) => ({ id, ref: `SYS-${id}`, title: `Rework Harbour Coffee feature pages as service pages, not blog posts ${id}`, status: 'working', summary: 's', tags: [], updated_at: now, priority: 'high', used_cost: 1234.5, workers_running: 3, workers_attention: 2, ...extra });
const tasks = `<div class="rows">${taskRow(task(1), { place: { position: 1, count: 3 } })}${taskRow(task(2))}</div>`;
const html = `<main class="col-list" id="w">${runs}${tasks}</main><div id="g">${group}</div>`;

// Every row: the text column's words must end before the first thing on its right starts, and
// must not spill past the column itself.
const faultsAt = () =>
  [...document.querySelectorAll('.row')].flatMap((row) => {
    const body = row.querySelector(':scope > .row-body');
    if (!body || !body.offsetParent) return [];
    const right = [...row.children].filter((el) => el !== body && el.getBoundingClientRect().width > 0);
    const col = body.getBoundingClientRect();
    const out = [];
    // A waiting row never squeezes its title and line into a sliver beside its buttons: the text gets
    // at least 180px, or the whole row with the buttons underneath.
    if (row.classList.contains('run-wait') && col.width < 180) out.push(`text squeezed to ${Math.round(col.width)}px beside the buttons`);
    const walker = document.createTreeWalker(body, 4);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!n.textContent.trim()) continue;
      // Text cut off on purpose (a title ending in an ellipsis) only counts where it shows.
      let clip = { left: -1e9, right: 1e9, top: -1e9, bottom: 1e9 };
      for (let el = n.parentElement; el && el !== row; el = el.parentElement) {
        const s = getComputedStyle(el);
        if (s.overflowX !== 'visible' || s.overflowY !== 'visible') {
          const c = el.getBoundingClientRect();
          clip = { left: Math.max(clip.left, c.left), right: Math.min(clip.right, c.right), top: Math.max(clip.top, c.top), bottom: Math.min(clip.bottom, c.bottom) };
        }
      }
      const r = new Range();
      r.selectNodeContents(n);
      for (const raw of r.getClientRects()) {
        const b = { left: Math.max(raw.left, clip.left), right: Math.min(raw.right, clip.right), top: Math.max(raw.top, clip.top), bottom: Math.min(raw.bottom, clip.bottom) };
        if (b.right - b.left < 1 || b.bottom - b.top < 1) continue;
        const word = n.textContent.trim().slice(-24);
        if (b.right > col.right + 1) out.push(`"${word}" past its column by ${Math.round(b.right - col.right)}px`);
        for (const el of right) {
          const e = el.getBoundingClientRect();
          if (b.right > e.left + 1 && b.left < e.right - 1 && b.bottom > e.top + 1 && b.top < e.bottom - 1) out.push(`"${word}" under .${el.className.split(' ').join('.')}`);
        }
      }
    }
    // No line of it starts or ends with a stray separator dot, however the line is built: every "·"
    // that shows has words before it and after it on its own line.
    const t = body.querySelector('.meta-t');
    if (t) {
      const tb = t.getBoundingClientRect();
      const chars = [];
      const tw = document.createTreeWalker(t, 4);
      for (let n = tw.nextNode(); n; n = tw.nextNode()) {
        for (let i = 0; i < n.length; i++) {
          if (!n.data[i].trim() || n.data[i] === '\u2060') continue;
          const r = new Range();
          r.setStart(n, i);
          r.setEnd(n, i + 1);
          const b = [...r.getClientRects()].find((x) => x.width >= 0.5);
          if (b && b.right > tb.left + 1 && b.left < tb.right - 1) chars.push({ c: n.data[i], mid: (b.top + b.bottom) / 2 });
        }
      }
      chars.forEach((ch, i) => {
        if (ch.c !== '·') return;
        const line = (o) => o && Math.abs(o.mid - ch.mid) <= 6;
        if (!line(chars[i - 1])) out.push(`a line starts with "·" (${t.textContent.slice(0, 40)})`);
        if (!line(chars[i + 1])) out.push(`a line ends with "·" (${t.textContent.slice(0, 40)})`);
      });
    }
    // A piece of the line ("6 sessions", "$0.38 so far") never splits across lines when it would fit
    // the column on one line.
    for (const seg of body.querySelectorAll('.m-seg')) {
      const r = new Range();
      r.selectNodeContents(seg);
      const mids = [...r.getClientRects()].filter((b) => b.width >= 1).map((b) => (b.top + b.bottom) / 2);
      if (Math.max(...mids) - Math.min(...mids) <= 6) continue;
      seg.style.whiteSpace = 'nowrap';
      seg.style.maxWidth = 'none';
      const natural = seg.getBoundingClientRect().width;
      seg.style.whiteSpace = '';
      seg.style.maxWidth = '';
      if (natural <= col.width - 1) out.push(`"${seg.textContent}" split across lines though it fits`);
    }
    return out.map((f) => `${row.querySelector('.row-title')?.textContent.slice(0, 20)}: ${f}`);
  });

test('row text never runs under the pill or buttons on its right, desktop list column or phone', { timeout: 180000 }, async (t) => {
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body>${html}</body></html>`);
  const faults = [];
  // Desktop: the list column dragged anywhere from its narrowest (320px, public/app.js LIST_MIN) to wide.
  for (let w = 320; w <= 760; w += 4) {
    await page.evaluate((px) => { for (const id of ['w', 'g']) document.getElementById(id).style.width = `${px}px`; }, w);
    for (const f of await page.evaluate(faultsAt)) faults.push(`desktop ${w}px: ${f}`);
  }
  // Phones: full-width list with the phone media rules in force.
  await page.evaluate(() => { for (const id of ['w', 'g']) document.getElementById(id).style.width = ''; });
  for (let w = 320; w <= 480; w += 4) {
    await page.setViewportSize({ width: w, height: 900 });
    for (const f of await page.evaluate(faultsAt)) faults.push(`phone ${w}px: ${f}`);
  }
  const uniq = [...new Set(faults.map((f) => f.replace(/^(desktop|phone) \d+px: /, '$1: ').replace(/by \d+px/, 'by Npx')))];
  assert.deepEqual(uniq, [], `${faults.length} faults, e.g. ${faults.slice(0, 5).join(' | ')}`);
  // The case from the report, at the width it was seen: the whole line shows, "so far" included.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(() => { document.getElementById('w').style.width = '392px'; });
  const meta = await page.evaluate(() => {
    const row = document.querySelector('.run-live');
    const r = new Range();
    r.selectNodeContents(row.querySelector('.meta-t'));
    const p = row.querySelector('.pill').getBoundingClientRect();
    return { text: row.querySelector('.meta-t').textContent, metaRight: Math.max(...[...r.getClientRects()].filter((x) => x.width >= 1).map((x) => x.right)), pillLeft: p.left };
  });
  assert.match(meta.text, /\$0\.38 so far$/);
  assert.ok(meta.metaRight <= meta.pillLeft, `meta words end ${meta.metaRight}, pill starts ${meta.pillLeft}`);
  console.log(JSON.stringify({ proof: 'no row text under its pill/amount/buttons at list widths 320-760px and phones 320-480px' }));
});
