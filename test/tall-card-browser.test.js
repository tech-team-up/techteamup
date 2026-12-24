/* global document, innerHeight, getComputedStyle */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { pageSettled, quiet, setup } from './helpers.js';

// A tall decision card (a long context with a big copy box, "Show all" and "Earlier summaries"
// open) must never take the whole task page: the conversation keeps a strip of the screen (on desktop
// about a third, at most 280px; on a phone the last few lines) so it can always be seen and scrolled, the message box stays fully in view, and
// a copy box in the folded context opens at its standard most on a desktop (about 16 lines, never more
// than 60% of the screen), never the whole long text, and its handle drags it; on a phone it never
// scrolls on its own (the header is the one thing that scrolls). Real app, real
// stylesheet, in Chrome at desktop and phone sizes, with the phone keyboard up too.

const CHROME = '/usr/bin/google-chrome';
const PHONE = { deviceScaleFactor: 1, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (Linux; Android 15; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36' };
const SCREENS = [
  { name: 'desktop-1440x900', context: { viewport: { width: 1440, height: 900 } } },
  { name: 'desktop-1280x720', context: { viewport: { width: 1280, height: 720 } } },
  { name: 'phone-412x915', context: { viewport: { width: 412, height: 915 }, ...PHONE } },
  { name: 'phone-412x500-keyboard', context: { viewport: { width: 412, height: 500 }, ...PHONE } },
];

const BRIEF = Array.from({ length: 60 }, (_, i) => `${i + 1}. Step ${i + 1} of the brief: change the page title and check it on the live site.`).join('\n');
const CONTEXT = `Checked again this morning: nothing clashes.\n\n\`\`\`Brief for the builder\n${BRIEF}\n\`\`\`\n\n${'Before sending, let the builder finish its current changes first. '.repeat(12)}\n\nOld links keep working.`;

test('a tall decision card never hides the conversation, at desktop and phone sizes', { timeout: 180000, skip: !fs.existsSync(CHROME) && 'no Chrome' }, async (t) => {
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
  const tk = await ctx.tasks.create({ brand: 'SC', title: 'Search review of the site: quick wins', brief: 'b', request: 'Please sort this out.', start: false });
  for (let i = 1; i <= 10; i++) ctx.tasks.update(tk.ref, { summary: `Brief checked again, round ${i}: no clashes, old addresses will redirect.` });
  ctx.tasks.update(tk.ref, { status: 'needs_you', needs: 'Paste the brief below to the builder once its current changes are done, then tap Done', context: CONTEXT, options: ['Done', 'Change the brief'] });

  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  t.after(() => browser.close());
  const faults = [];
  for (const sc of SCREENS) {
    const c = await browser.newContext(sc.context);
    const page = await c.newPage();
    await page.goto(`${base}/t/${tk.ref}`, { waitUntil: 'networkidle' });
    await pageSettled(page);
    for (const state of ['folded', 'open']) {
      if (state === 'open') {
        await page.evaluate(() => {
          document.querySelector('.task-top [data-ctx-toggle]').click();
          document.querySelector('.task-top .sum-log').open = true;
        });
        await page.waitForFunction(() => !!document.querySelector('.task-top .context.all') && document.querySelector('.task-top .sum-log').open, null, { timeout: 5000 }).catch(() => {});
        await pageSettled(page);
      }
      const m = await page.evaluate(() => {
        const h = (s) => document.querySelector(s).getBoundingClientRect();
        return {
          task: h('.task').height,
          top: h('.task-top').height,
          topFull: document.querySelector('.task-top').scrollHeight,
          chat: h('.task-scroll').height,
          composerBottom: h('.task .composer').bottom,
          copy: h('.task-top .copy-text').height,
          copyScrolls: /(auto|scroll)/.test(getComputedStyle(document.querySelector('.task-top .copy-text')).overflowY),
          vh: innerHeight,
          open: !!document.querySelector('.task-top .context.all') && document.querySelector('.task-top .sum-log').open,
        };
      });
      const what = `${sc.name} ${state}`;
      if (state === 'open' && !m.open) faults.push(`${what}: Show all / Earlier summaries did not open`);
      if (state === 'open' && m.topFull <= m.top) faults.push(`${what}: the card was not tall enough to test (${m.topFull}px)`);
      const want = (sc.name.startsWith('phone') ? Math.min(0.15 * m.task, 140) : Math.min(0.3 * m.task, 280)) - 1;
      if (!sc.name.startsWith('phone') && m.chat < want) faults.push(`${what}: conversation only ${Math.round(m.chat)}px tall (wants ${Math.round(want)}px)`);
      if (m.composerBottom > m.vh + 1) faults.push(`${what}: message box runs off the screen`);
      if (m.top < 0.25 * m.task) faults.push(`${what}: card squeezed to ${Math.round(m.top)}px`);
      // A desktop copy box opens at its standard most; a phone shows the email in full inside the one
      // scrolling header (phone-card-scroll-browser.test.js), never in a scroll box of its own.
      const copyMost = Math.min(24 * 13.5 + 20, 0.6 * m.vh);
      if (!sc.name.startsWith('phone') && state === 'folded' && m.copy > copyMost + 1) faults.push(`${what}: copy box ${Math.round(m.copy)}px tall in the folded card (most ${Math.round(copyMost)}px)`);
      if (sc.name.startsWith('phone') && m.copyScrolls) faults.push(`${what}: the copy box scrolls on its own`);
    }
    await c.close();
  }
  assert.deepEqual(faults, []);
});

// On a computer the card scrolls inside the header, so its answers stick to the foot of what shows:
// before, a card a little taller than its room cut Approve in half with nothing to say there was more.
test('on a computer the answers of a tall card stay whole and tappable, scrolled or not', { timeout: 120000, skip: !fs.existsSync(CHROME) && 'no Chrome' }, async (t) => {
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
  const long = 'The page says who it helps in the first line and keeps the opening hours. '.repeat(12);
  const ask = await ctx.tasks.create({ brand: 'SC', title: 'Brief for the builder', brief: 'b', request: 'Please sort this out.', start: false });
  ctx.tasks.update(ask.ref, { status: 'needs_you', needs: 'Send the brief below to the builder', context: CONTEXT, options: ['Done', 'Change the brief'] });
  const done = await ctx.tasks.create({ brand: 'SC', title: 'Rewrite the About page', brief: 'b', request: 'Please sort this out.', start: false });
  ctx.tasks.update(done.ref, { status: 'review', summary: 'About page rewritten', next_step: 'nothing', result: long, purpose: long });

  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  t.after(() => browser.close());
  const faults = [];
  for (const [width, height] of [[1440, 900], [1280, 720]]) {
    const c = await browser.newContext({ viewport: { width, height } });
    const page = await c.newPage();
    for (const ref of [ask.ref, done.ref]) {
      await page.goto(`${base}/t/${ref}`, { waitUntil: 'networkidle' });
      await pageSettled(page);
      for (const state of ['folded', 'open', 'open, half way down']) {
        if (state === 'open') await page.evaluate(() => document.querySelector('.task-top [data-ctx-toggle]').click());
        if (state.endsWith('down')) await page.evaluate(() => (document.querySelector('.task-top').scrollTop = 120));
        await pageSettled(page);
        const m = await page.evaluate(() => {
          const top = document.querySelector('.task-top');
          const end = top.getBoundingClientRect().bottom;
          const buttons = [...top.querySelectorAll('.decide-box > .answer .btn')];
          return {
            tall: top.scrollHeight > top.clientHeight + 1,
            count: buttons.length,
            // How much of the card shows under its answers while more of it is still below.
            under: top.scrollHeight - top.scrollTop - top.clientHeight > 80 ? Math.round(end - top.querySelector('.decide-box > .answer').getBoundingClientRect().bottom) : 0,
            cut: buttons
              .filter((b) => {
                const r = b.getBoundingClientRect();
                const at = (y) => b.contains(document.elementFromPoint(r.left + r.width / 2, y));
                return r.bottom > end || !at(r.top + 3) || !at(r.bottom - 3);
              })
              .map((b) => b.textContent.trim()),
          };
        });
        const what = `${width}x${height} ${ref} ${state}`;
        if (!m.count) faults.push(`${what}: no answer buttons`);
        if (state === 'open' && !m.tall) faults.push(`${what}: the card was not tall enough to test`);
        if (m.under > 1) faults.push(`${what}: ${m.under}px of the card shows under its answers`);
        if (m.cut.length) faults.push(`${what}: cut off: ${m.cut.join(', ')}`);
      }
    }
    await c.close();
  }
  assert.deepEqual(faults, []);
});
