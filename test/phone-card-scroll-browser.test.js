/* global document, getComputedStyle */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { pageSettled, quiet, setup } from './helpers.js';

// On a phone (touch screen), nothing inside a card scrolls on its own. The open card drawer is the
// one thing that scrolls, so a thumb swipe anywhere on the card moves the card, including a swipe
// that starts on a long email in a copy box or on the opened "Earlier summaries" list. A box with
// its own scroll inside the drawer catches the swipe and the card stops moving, which made long
// email cards hard to get through. The email shows in full instead (Copy still copies all of it),
// and the drag handle, which only sized that inner scroll, is not shown. Real app, real
// stylesheet, Chrome with touch at phone sizes (448x518 as reported, and a full Pixel 9 Pro XL screen).

const CHROME = '/usr/bin/google-chrome';
const PHONE = { deviceScaleFactor: 1, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36' };
const SCREENS = [
  { name: 'phone-448x518', viewport: { width: 448, height: 518 } },
  { name: 'phone-412x915', viewport: { width: 412, height: 915 } },
];

const EMAIL = Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of the email body, long enough to wrap on a phone screen.`).join('\n');
const CONTEXT = `Your answers are recorded. This is a new email to Sam.\n\nFrom: Alex Field <alex@example.com>\nTo: Sam Lee <sam@example.com>\nSubject: Your brief\n\n\`\`\`Email to Sam\n${EMAIL}\n\`\`\`\n\nSend it when ready.`;

test('phone: a swipe that starts on a long email or the summaries list scrolls the card, never a box inside it', { timeout: 180000, skip: !fs.existsSync(CHROME) && 'no Chrome' }, async (t) => {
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
  const tk = await ctx.tasks.create({ brand: 'SC', title: 'Send Sam the brief', brief: `Draft this email for Sam.\n\n\`\`\`Email to Sam\n${EMAIL}\n\`\`\``, start: false });
  // The conversation holds the brief and a reply carrying the same long email.
  let sid = ctx.db.prepare('SELECT session_id FROM tasks WHERE ref = ?').get(tk.ref).session_id;
  if (!sid) {
    sid = 'api_phone_scroll';
    ctx.db.prepare('UPDATE tasks SET session_id = ? WHERE ref = ?').run(sid, tk.ref);
  }
  const t0 = Date.now() / 1000 - 600;
  ctx.adapter.messagesBySession[sid] = [
    { role: 'user', content: `Draft this email for Sam.\n\n\`\`\`Email to Sam\n${EMAIL}\n\`\`\``, timestamp: t0 },
    { role: 'assistant', content: `Here it is.\n\n\`\`\`Email to Sam\n${EMAIL}\n\`\`\``, timestamp: t0 + 60 },
  ];
  for (let i = 1; i <= 30; i++) ctx.tasks.update(tk.ref, { summary: `Round ${i}: the brief was checked again and nothing clashes with the earlier plan.` });
  ctx.tasks.update(tk.ref, { status: 'needs_you', needs: 'Send Sam the email below?', context: CONTEXT, action: 'Send the email' });

  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  t.after(() => browser.close());
  const faults = [];
  for (const sc of SCREENS) {
    const c = await browser.newContext({ viewport: sc.viewport, ...PHONE });
    const page = await c.newPage();
    await page.goto(`${base}/t/${tk.ref}`, { waitUntil: 'networkidle' });
    await pageSettled(page);
    // Open the card drawer (as it was when the fault was reported) and the earlier summaries.
    await page.evaluate(() => {
      if (!document.querySelector('.task.drawer-open')) document.querySelector('.drawer-bar')?.click();
    });
    await page.waitForFunction(() => !!document.querySelector('.task.drawer-open'), null, { timeout: 5000 }).catch(() => {});
    await page.evaluate(() => {
      const s = document.querySelector('.task-top .sum-log');
      if (s) s.open = true;
    });
    await pageSettled(page);
    const what = sc.name;
    const m = await page.evaluate(() => {
      const top = document.querySelector('.task-top');
      const inner = [...top.querySelectorAll('*')].filter((e) => {
        const cs = getComputedStyle(e);
        return /(auto|scroll)/.test(cs.overflowY) && e.scrollHeight > e.clientHeight + 1 && e.getClientRects().length > 0;
      }).map((e) => `${e.tagName.toLowerCase()}.${e.className}`);
      const pre = top.querySelector('.copy-text');
      const grip = top.querySelector('.copy-grip');
      return {
        open: !!document.querySelector('.task.drawer-open'),
        topScrolls: top.scrollHeight > top.clientHeight + 1,
        inner,
        emailFull: pre ? pre.scrollHeight <= pre.clientHeight + 1 : false,
        gripShown: !!grip && grip.getClientRects().length > 0,
      };
    });
    if (!m.open) faults.push(`${what}: the card drawer did not open`);
    if (!m.topScrolls) faults.push(`${what}: the card was not tall enough to test`);
    if (m.inner.length) faults.push(`${what}: scroll areas inside the card: ${m.inner.join(', ')}`);
    if (!m.emailFull) faults.push(`${what}: the email is cut off in its own scroll box`);
    if (m.gripShown) faults.push(`${what}: the drag handle shows on a touch screen`);

    // A real finger swipe up that starts on the email: the card moves.
    for (const sel of ['.task-top .copy-text', '.task-top .sum-log ol']) {
      await page.evaluate((s) => document.querySelector(s).scrollIntoView({ block: 'center' }), sel);
      await pageSettled(page);
      const box = await page.evaluate((s) => {
        const r = document.querySelector(s).getBoundingClientRect();
        const top = document.querySelector('.task-top').getBoundingClientRect();
        const y0 = Math.max(r.top, top.top) + 10;
        const y1 = Math.min(r.bottom, top.bottom) - 10;
        return { x: r.left + r.width / 2, y: y1, room: y1 - y0 };
      }, sel);
      const before = await page.evaluate(() => document.querySelector('.task-top').scrollTop);
      const cdp = await c.newCDPSession(page);
      const dist = Math.min(160, Math.max(40, box.room));
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x, y: box.y }] });
      for (let i = 1; i <= 10; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: box.x, y: box.y - (i * dist) / 10 }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await page.waitForTimeout(400);
      const after = await page.evaluate(() => document.querySelector('.task-top').scrollTop);
      if (after - before < 20) faults.push(`${what}: a swipe on ${sel} moved the card ${Math.round(after - before)}px`);
    }
    // The conversation: the brief (with its long email) opened. Nothing in it scrolls on its own,
    // and a swipe that starts on the email moves the conversation.
    await page.evaluate(() => {
      if (document.querySelector('.task.drawer-open')) document.querySelector('.drawer-close')?.click();
    });
    await page.goto(`${base}/t/${tk.ref}`, { waitUntil: 'networkidle' });
    await pageSettled(page);
    await page.evaluate(() => {
      for (const d of document.querySelectorAll('.task-scroll details')) d.open = true;
    });
    await pageSettled(page);
    const conv = await page.evaluate(() => {
      const s = document.querySelector('.task-scroll');
      const pre = s.querySelector('.copy-text');
      const inner = [...s.querySelectorAll('*')].filter((e) => /(auto|scroll)/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight + 1 && e.getClientRects().length > 0).map((e) => `${e.tagName.toLowerCase()}.${e.className}`);
      return { has: !!pre, inner, full: pre ? pre.scrollHeight <= pre.clientHeight + 1 : false };
    });
    if (!conv.has) faults.push(`${what}: no email in the conversation to test`);
    if (conv.inner.length) faults.push(`${what}: scroll areas inside the conversation: ${conv.inner.join(', ')}`);
    if (conv.has && !conv.full) faults.push(`${what}: the email in the conversation is cut off in its own scroll box`);
    if (conv.has) {
      // Put the email's top in the middle of the conversation, then swipe each way on it.
      await page.evaluate(() => {
        const s = document.querySelector('.task-scroll');
        const r = s.getBoundingClientRect();
        s.scrollTop += s.querySelector('.copy-text').getBoundingClientRect().top - (r.top + r.height / 3);
      });
      await pageSettled(page);
      const cdp = await c.newCDPSession(page);
      const pt = await page.evaluate(() => {
        const s = document.querySelector('.task-scroll').getBoundingClientRect();
        const p = document.querySelector('.task-scroll .copy-text').getBoundingClientRect();
        const y = Math.max(p.top, s.top) + Math.min(40, (Math.min(p.bottom, s.bottom) - Math.max(p.top, s.top)) / 2);
        return { x: p.left + p.width / 2, y, on: document.elementFromPoint(p.left + p.width / 2, y)?.closest('.copy-text') ? 'email' : 'other' };
      });
      if (pt.on !== 'email') faults.push(`${what}: could not put a finger on the email in the conversation`);
      let moved = 0;
      for (const dy of [-6, 6]) {
        const before = await page.evaluate(() => document.querySelector('.task-scroll').scrollTop);
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: pt.x, y: pt.y + (dy < 0 ? 60 : 0) }] });
        for (let i = 1; i <= 10; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: pt.x, y: pt.y + (dy < 0 ? 60 : 0) + i * dy }] });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await page.waitForTimeout(400);
        moved += Math.abs((await page.evaluate(() => document.querySelector('.task-scroll').scrollTop)) - before);
      }
      if (moved < 40) faults.push(`${what}: swipes on the email in the conversation moved it ${Math.round(moved)}px`);
    }
    await c.close();
  }
  assert.deepEqual(faults, []);
});
