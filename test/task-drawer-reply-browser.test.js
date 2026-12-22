/* global document, location */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { pageSettled, quiet, setup } from './helpers.js';

// Reply on a Needs you card opens the message box. On a phone the card is a drawer over the task and
// the message box under it is inert, so Reply folds the card to its bar first and the box takes the
// focus (the keyboard opens). The same holds for a link that opens the task at #reply, and the folded
// card stays folded on reload. Real app, real stylesheet, Chrome at the owner's phone size.

const CHROME = '/usr/bin/google-chrome';
const PHONE = { viewport: { width: 448, height: 518 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (Linux; Android 15; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36' };

const state = (page) =>
  page.evaluate(() => {
    const root = document.querySelector('.task');
    const box = root.querySelector('.composer textarea');
    return {
      open: root.classList.contains('drawer-open'),
      focused: document.activeElement === box,
      inert: !!box.closest('[inert]'),
      hash: location.hash,
    };
  });

test('Reply on a phone folds the card and puts the cursor in the message box', { timeout: 180000, skip: !fs.existsSync(CHROME) && 'no Chrome' }, async (t) => {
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
  const act = await ctx.tasks.create({ brand: 'SC', title: 'Send the access email', brief: 'b', start: false });
  ctx.tasks.update(act.ref, { status: 'needs_you', needs: 'Approve the access email', context: 'From: the office\nTo: a client\n\nThe body as it will be sent.', action: 'Send the email' });

  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  t.after(() => browser.close());
  const faults = [];
  const errors = [];

  for (const tk of [act]) {
    const c = await browser.newContext({ ...PHONE, serviceWorkers: 'block' });
    const page = await c.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${base}/t/${tk.ref}`, { waitUntil: 'networkidle' });
    await pageSettled(page);
    let s = await state(page);
    if (!s.open) faults.push(`${tk.ref}: card not open as a drawer to start with`);
    const reply = page.locator('.task-top a[data-reply]:visible').first();
    if (!(await reply.count())) {
      faults.push(`${tk.ref}: no Reply on the card`);
      continue;
    }
    await reply.scrollIntoViewIfNeeded();
    await reply.tap();
    await page.waitForTimeout(300);
    s = await state(page);
    if (s.open) faults.push(`${tk.ref}: Reply left the card covering the screen`);
    if (s.inert) faults.push(`${tk.ref}: message box still locked behind the card after Reply`);
    if (!s.focused) faults.push(`${tk.ref}: Reply did not put the cursor in the message box`);
    await page.reload({ waitUntil: 'networkidle' });
    await pageSettled(page);
    if ((await state(page)).open) faults.push(`${tk.ref}: the card opened again on reload after Reply`);
    await c.close();

    // A link to the task at #reply (a card's Reply from the list on a phone).
    const c2 = await browser.newContext({ ...PHONE, serviceWorkers: 'block' });
    const p2 = await c2.newPage();
    p2.on('pageerror', (e) => errors.push(e.message));
    await p2.goto(`${base}/t/${tk.ref}#reply`, { waitUntil: 'networkidle' });
    await pageSettled(p2);
    s = await state(p2);
    if (s.open || s.inert || !s.focused) faults.push(`${tk.ref}: opened at #reply but the message box is not ready (${JSON.stringify(s)})`);
    await c2.close();
  }

  assert.deepEqual(errors, []);
  assert.deepEqual(faults, []);
});
