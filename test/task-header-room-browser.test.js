/* global document, innerHeight */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { setEstimateOf } from '../src/views.js';
import { pageSettled, quiet, setup } from './helpers.js';

// A task page on a phone keeps the whole app in reach however much the header holds (tags, title,
// progress, pause, priority, helpers, the latest note): the conversation keeps at least 45% of the
// screen, the message box stays on screen, the progress line sits in view at the top of the header,
// the tags take one line, and the rest of the header scrolls in the space left. Real app, real
// stylesheet, in Chrome at phone sizes (including one with the keyboard up) and on desktop.

const CHROME = '/usr/bin/google-chrome';
const PHONE = { deviceScaleFactor: 1, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36' };
const SCREENS = [
  { name: 'phone-448x518-keyboard', phone: true, context: { viewport: { width: 448, height: 518 }, ...PHONE } },
  { name: 'phone-412x915', phone: true, context: { viewport: { width: 412, height: 915 }, ...PHONE } },
  { name: 'phone-360x640', phone: true, context: { viewport: { width: 360, height: 640 }, ...PHONE } },
  { name: 'desktop-1280x720', phone: false, context: { viewport: { width: 1280, height: 720 } } },
];

const NOTE = `Plan and acceptance list kept in the task folder.\n\n${'The app opens on a sign-in choice and then runs the server\'s own screens, so every screen is the same as on the web. '.repeat(10)}`;

test('a long task header never crowds out the conversation or the message box', { timeout: 180000, skip: !fs.existsSync(CHROME) && 'no Chrome' }, async (t) => {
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
  // A going estimate, so the progress line shows (the server's own estimate needs a run).
  const start = Date.now() - 5 * 60000;
  setEstimateOf((x) => (x.status === 'working' ? { start, end: start + 60 * 60000, source: 'agent', factor: 1, measured: 0, steps: { done: 1, total: 11 } } : null));
  t.after(() => setEstimateOf(() => null));
  const base = `http://127.0.0.1:${server.address().port}`;
  const tk = await ctx.tasks.create({ brand: 'SC', title: 'Phone apps for the workspace, signed in to your own server or a managed one', brief: 'b', start: false });
  ctx.tasks.update(tk.ref, {
    summary: 'Plan set: three parallel lanes started (server support, a free push relay, and the phone app shells), each tested before release.',
    context: NOTE,
  });

  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  t.after(() => browser.close());
  const faults = [];
  for (const sc of SCREENS) {
    const c = await browser.newContext(sc.context);
    const page = await c.newPage();
    await page.goto(`${base}/t/${tk.ref}`, { waitUntil: 'networkidle' });
    await pageSettled(page);
    const m = await page.evaluate(() => {
      const h = (s) => document.querySelector(s)?.getBoundingClientRect() || null;
      const top = document.querySelector('.task-top');
      return {
        task: h('.task').height,
        top: h('.task-top'),
        topFull: top.scrollHeight,
        chat: h('.task-scroll').height,
        composerBottom: h('.task .composer').bottom,
        prog: h('.task-top .prog-box'),
        note: !!document.querySelector('.task-top .note-card'),
        tags: h('.task-head .task-tags'),
        vh: innerHeight,
      };
    });
    const what = sc.name;
    if (process.env.SHOTS_DIR) await page.screenshot({ path: `${process.env.SHOTS_DIR}/${what}.png` });
    if (!m.prog) faults.push(`${what}: no progress box to test`);
    if (!m.note) faults.push(`${what}: no latest note to test`);
    const want = (sc.phone ? 0.45 * m.task : Math.min(0.3 * m.task, 280)) - 1;
    if (m.chat < want) faults.push(`${what}: conversation only ${Math.round(m.chat)}px tall (wants ${Math.round(want)}px)`);
    if (m.composerBottom > m.vh + 1) faults.push(`${what}: message box runs off the screen`);
    if (sc.phone) {
      if (m.topFull <= m.top.height + 1) faults.push(`${what}: header not tall enough to test (${m.topFull}px)`);
      if (m.prog && m.prog.bottom > m.top.bottom + 1) faults.push(`${what}: progress line below the fold of the header (${Math.round(m.prog.bottom)} > ${Math.round(m.top.bottom)})`);
      if (m.tags && m.tags.height > 40) faults.push(`${what}: tags stacked ${Math.round(m.tags.height)}px tall`);
      // The rest of the header is still reachable: scroll it to the end and the latest note comes into view.
      const seen = await page.evaluate(() => {
        const top = document.querySelector('.task-top');
        top.scrollTop = top.scrollHeight;
        const a = top.getBoundingClientRect();
        const n = document.querySelector('.task-top .note-card').getBoundingClientRect();
        return n.bottom <= a.bottom + 1 && n.bottom > a.top;
      });
      if (!seen) faults.push(`${what}: latest note can't be scrolled into view`);
    }
    await c.close();
  }
  assert.deepEqual(faults, []);
});
