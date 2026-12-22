/* global document, getComputedStyle */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { projectSet } from '../src/projects.js';
import { quiet, setup, tick } from './helpers.js';

// Working from a project's chat in a real browser: a card in the chat is answered there and the
// answer reaches its own task, never the chat; on a computer a task opens beside the chat (which
// stays where it was) and the edge between them drags; on a phone the task opens on its own page.
const CHROME = '/usr/bin/google-chrome';
const SIZES = [
  { name: 'desktop', viewport: { width: 1440, height: 900 } },
  { name: 'phone', viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (Linux; Android 15; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36' },
];

for (const size of SIZES) {
  test(`${size.name}: a card in a project chat answers its own task, and a task opens beside the chat`, { timeout: 180000 }, async (t) => {
    const ctx = setup();
    const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
    const server = await new Promise((r) => {
      const s = app.listen(0, '127.0.0.1', () => r(s));
    });
    t.after(() => {
      ctx.tasks.stop();
      server.closeAllConnections();
      server.close();
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    projectSet(ctx.db, { name: 'Spring Shoot', brand: 'HC', ongoing: true });
    await ctx.tasks.create({ brand: 'HC', project: 'Spring Shoot', title: 'Draft the proposal', brief: 'b', start: false });
    await ctx.tasks.create({ brand: 'HC', project: 'Spring Shoot', title: 'Check kit availability', brief: 'b', start: false });
    ctx.tasks.update('HC-2', { status: 'working', summary: 'Checking the kit list' });

    const browser = await chromium.launch({ executablePath: CHROME });
    t.after(() => browser.close());
    const context = await browser.newContext({ viewport: size.viewport, isMobile: !!size.isMobile, hasTouch: !!size.hasTouch, userAgent: size.userAgent });
    const page = await context.newPage();
    await page.goto(`${base}/chats/p/spring-shoot`);
    await page.waitForSelector('.chatview [data-part="thread"]', { state: 'attached' });
    const chatRef = await page.evaluate(() => document.querySelector('.chatview').dataset.ref);

    // A question comes back while the owner is in the chat: its card shows there by itself.
    ctx.tasks.update('HC-1', { status: 'needs_you', needs: 'Which day for the shoot?', options: ['Monday', 'Tuesday'] });
    await page.waitForSelector('.chatview li.t-chat-card[data-card-of="HC-1"] form.answer button[value="Tuesday"]', { timeout: 15000 });
    // The tap guard takes a tap once the button has stayed put (public/tapguard.js), as on any card.
  await page.waitForTimeout(1200);
  await page.click('.chatview li.t-chat-card[data-card-of="HC-1"] form.answer button[value="Tuesday"]');
    for (let i = 0; i < 200 && getTask(ctx.db, 'HC-1').status === 'needs_you'; i++) await tick(25);
    assert.equal(getTask(ctx.db, 'HC-1').status, 'working', 'the tap answered the task itself');
    const chat = getTask(ctx.db, chatRef);
    assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM task_runs WHERE task_id = ?').get(chat.id).n, 0, 'nothing went to the chat');
    assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM queued WHERE task_id = ?').get(chat.id).n, 0);
    // The card settles in the conversation with how it ended.
    await page.waitForSelector('.chatview li.t-chat-past', { timeout: 15000 });
    assert.match(await page.textContent('.chatview li.t-chat-past'), /Draft the proposal.*Answer: Tuesday/s);

    // Following one job down: its link opens it beside the chat on a computer.
    ctx.tasks.update('HC-2', { status: 'review', result: 'Kit is free all week', purpose: 'p' });
    await page.waitForSelector('.chatview li.t-chat-card[data-card-of="HC-2"] a.card-link', { timeout: 15000 });
    await page.click('.chatview li.t-chat-card[data-card-of="HC-2"] a.card-link');
    if (size.name === 'phone') {
      await page.waitForURL(`${base}/t/HC-2`);
      return;
    }
    await page.waitForSelector('#beside [data-task-root][data-ref="HC-2"]', { state: 'attached' });
    assert.equal(new URL(page.url()).pathname, '/chats/p/spring-shoot', 'the chat stays the page');
    assert.equal(await page.evaluate(() => document.querySelector('#detail > .chat-split > .chatview')?.dataset.ref), chatRef, 'the chat is still there');
    const widths = () => page.evaluate(() => ({ chat: document.querySelector('.chatview').getBoundingClientRect().width, beside: document.querySelector('#beside').getBoundingClientRect().width }));
    const before = await widths();
    assert.ok(before.chat > 300 && before.beside >= 360, `both have room: ${JSON.stringify(before)}`);
    // Drag the edge: the task beside gets wider, and the width is kept.
    const h = await page.locator('[data-beside-resize]').boundingBox();
    await page.mouse.move(h.x + h.width / 2, h.y + 200);
    await page.mouse.down();
    await page.mouse.move(h.x - 120, h.y + 200, { steps: 6 });
    await page.mouse.up();
    const after = await widths();
    assert.ok(after.beside > before.beside + 80, `dragged wider: ${JSON.stringify({ before, after })}`);
    assert.ok(+(await page.evaluate(() => localStorage.getItem('besideW'))) > 0);
    // Approve from the task beside: it is Done, and the chat says so.
    await page.waitForTimeout(1200);
  await page.click('#beside form.approve button[name="approve"]');
    for (let i = 0; i < 200 && getTask(ctx.db, 'HC-2').status !== 'done'; i++) await tick(25);
    assert.equal(getTask(ctx.db, 'HC-2').status, 'done');
    await page.waitForSelector('.chatview li.t-chat-done', { timeout: 15000 });
    // Close: the chat has its full width back.
    await page.click('[data-beside-close]');
    assert.equal(await page.evaluate(() => document.querySelector('#beside').hidden), true);
    assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('[data-beside-resize]')).display), 'none');
  });
}
