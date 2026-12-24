/* global document, innerHeight, location */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { pageSettled, quiet, setup } from './helpers.js';

// Every card on a phone has Reply beside Close at its foot, in view without scrolling, whatever its
// answers are (one action, a choice, a review, questions), and it opens the message box. On a phone the card is a drawer over the task and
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
  const act = await ctx.tasks.create({ brand: 'SC', title: 'Send the access email', brief: 'b', request: 'Please sort this out.', start: false });
  ctx.tasks.update(act.ref, { status: 'needs_you', needs: 'Approve the access email', context: 'From: the office\nTo: a client\n\nThe body as it will be sent.', action: 'Send the email' });

  const long = Array.from({ length: 30 }, (_, i) => `Line ${i + 1} of what there is to know before answering.`).join('\n\n');
  const choice = await ctx.tasks.create({ brand: 'SC', title: 'Upload the ID', brief: 'b', request: 'Please sort this out.', start: false });
  ctx.tasks.update(choice.ref, { status: 'needs_you', needs: 'Upload your ID, then say when it is done', context: long, options: ['Done', "Can't do it now"] });
  const review = await ctx.tasks.create({ brand: 'SC', title: 'Fix the shop page', brief: 'b', request: 'Please sort this out.', start: false });
  ctx.tasks.update(review.ref, { status: 'review', next_step: 'nothing', summary: 'The page is fixed.', result: long, purpose: 'Wanted: the page fixed. Now: it is.' });
  const asks = await ctx.tasks.create({ brand: 'SC', title: 'Plan the range', brief: 'b', request: 'Please sort this out.', start: false });
  ctx.tasks.update(asks.ref, { status: 'needs_you', needs: '2 decisions on the range', questions: [{ question: 'Which size first?', context: long, options: ['Small', 'Large'] }, { question: 'Which colour?', options: ['Red', 'Blue'] }] });

  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  t.after(() => browser.close());
  const faults = [];
  const errors = [];

  for (const tk of [act, choice, review]) {
    const c = await browser.newContext({ ...PHONE, serviceWorkers: 'block' });
    const page = await c.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${base}/t/${tk.ref}`, { waitUntil: 'networkidle' });
    await pageSettled(page);
    let s = await state(page);
    if (!s.open) faults.push(`${tk.ref}: card not open as a drawer to start with`);
    const reply = page.locator('.task a[data-reply]:not([data-notdone]):visible');
    if ((await reply.count()) !== 1) {
      faults.push(`${tk.ref}: ${await reply.count()} Reply buttons with the card open, not one`);
      continue;
    }
    const at = await reply.boundingBox();
    const shut = await page.locator('.drawer-close').boundingBox();
    if (at.y + at.height > PHONE.viewport.height + 1) faults.push(`${tk.ref}: Reply is off the screen`);
    if (Math.abs(at.y - shut.y) > 1 || at.height < 44 || shut.height < 44 || at.x < shut.x + shut.width - 1) faults.push(`${tk.ref}: Close and Reply are not side by side at full height`);
    if ((await reply.innerText()).trim() !== 'Reply') faults.push(`${tk.ref}: the button reads ${await reply.innerText()}`);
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

  // Questions have their own answer box in the card: the button goes to it and the card stays.
  const c3 = await browser.newContext({ ...PHONE, serviceWorkers: 'block' });
  const p3 = await c3.newPage();
  p3.on('pageerror', (e) => errors.push(e.message));
  await p3.goto(`${base}/t/${asks.ref}`, { waitUntil: 'networkidle' });
  await pageSettled(p3);
  const go = p3.locator('.drawer-reply');
  if ((await go.innerText()).trim() !== 'Answer') faults.push(`questions: the button reads ${await go.innerText()}`);
  await go.tap();
  await p3.waitForTimeout(300);
  const q = await p3.evaluate(() => {
    const el = document.querySelector('form.qreply textarea');
    const r = el.getBoundingClientRect();
    return { open: document.querySelector('.task').classList.contains('drawer-open'), focused: document.activeElement === el, seen: r.top >= 0 && r.bottom <= innerHeight };
  });
  if (!q.open || !q.focused || !q.seen) faults.push(`questions: the answer box is not ready (${JSON.stringify(q)})`);
  await c3.close();

  assert.deepEqual(errors, []);
  assert.deepEqual(faults, []);
});
