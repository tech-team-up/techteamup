/* global document, location */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { quiet, setup, tick } from './helpers.js';

// A reply always goes to the task it was typed on. Otherwise the owner can send a typed reply
// on one task (say "...invoice from Acme Supplies to Harbour Coffee?"), the run through Needs you
// opens the next task a second later, and a "Harbour*" correction typed straight after goes to
// that other task. Now nothing moves on by itself: once a task no longer needs the owner, a tap
// or a typed reply alike, it stays on screen marked Done here and Next opens the next one (Back
// to list when none is left). The list changing never swaps the task under a draft.
const CHROME = '/usr/bin/google-chrome';
const SIZES = [
  { name: 'phone', viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (Linux; Android 15; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36' },
  { name: 'desktop', viewport: { width: 1440, height: 900 } },
];

for (const size of SIZES) {
  test(`${size.name}: a typed reply, a draft and a moving list never send words to another task`, { timeout: 180000 }, async (t) => {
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
    for (const title of ['VAT funding', 'Renewal', 'Summary one', 'Summary two', 'Summary three']) await ctx.tasks.create({ brand: 'SC', project: 'Content', title, brief: 'b', start: false });
    for (const ref of ['SC-1', 'SC-2', 'SC-3', 'SC-4', 'SC-5']) ctx.tasks.update(ref, { status: 'needs_you', needs: `Pick one for ${ref}`, options: ['Yes', 'No'] });

    // Where each owner message went: a started run's input or the task's queue.
    const landed = (text) =>
      ctx.db
        .prepare("select t.ref from task_runs r join tasks t on t.id = r.task_id where r.input like ? union select t.ref from queued q join tasks t on t.id = q.task_id where q.text like ?")
        .all(`%${text}%`, `%${text}%`)
        .map((r) => r.ref);
    const waitLanded = async (text) => {
      for (let i = 0; i < 200; i++) {
        const refs = landed(text);
        if (refs.length) return refs;
        await tick(25);
      }
      return [];
    };

    const browser = await chromium.launch({ executablePath: CHROME });
    t.after(() => browser.close());
    const context = await browser.newContext({ viewport: size.viewport, isMobile: !!size.isMobile, hasTouch: !!size.hasTouch, userAgent: size.userAgent });
    await context.addCookies([{ name: 'inbox_tab', value: 'needs_you', url: base }]);
    const page = await context.newPage();
    const onScreen = () => page.evaluate(() => document.querySelector('[data-task-root]')?.dataset.ref || null);
    const box = '[data-task-root] form.composer textarea';
    const sendBox = async (text) => {
      await page.fill(box, text);
      await page.click('[data-task-root] form.composer .send');
    };

    // 1. The incident: a typed reply, then a correction typed straight after.
    await page.goto(`${base}/t/SC-1`);
    await page.waitForSelector(box);
    await sendBox('One-off balancing invoice from Acme Supplies to Harbour Coffee?');
    assert.deepEqual(await waitLanded('balancing invoice'), ['SC-1']);
    await page.waitForTimeout(2500);
    assert.equal(await onScreen(), 'SC-1', 'a typed reply keeps its task on screen');
    assert.equal(new URL(page.url()).pathname, '/t/SC-1');
    await sendBox('Harbour*');
    assert.deepEqual(await waitLanded('Harbour*'), ['SC-1'], 'the correction goes to the task it was typed on');
    // Moving on is the owner's choice: the bar says it is done here and offers the next task.
    const next = '[data-task-root] [data-qrun] [data-next]';
    const doneMark = '[data-task-root] [data-qrun] [data-qrun-done]';
    await page.waitForSelector(`${next}:visible`, { timeout: 5000 });
    assert.ok(await page.isVisible(doneMark), 'Done here shows once the task no longer needs the owner');
    assert.equal((await page.textContent(`${next} [data-next-l]`)).trim(), 'Next');
    assert.match(await page.textContent('[data-task-root] [data-qrun-n]'), /^4 more need you$/);
    const movedFrom = async (ref) => {
      await page.waitForFunction((r) => { const x = document.querySelector('[data-task-root]')?.dataset.ref; return x && x !== r; }, ref, { timeout: 10000 });
      return onScreen();
    };
    await page.click(next);
    const second = await movedFrom('SC-1');

    // 2. A tap with words still in the reply box: the draft keeps its task on screen.
    await page.waitForSelector(box);
    await page.fill(box, `half typed note for ${second}`);
    await page.waitForTimeout(1200); // the tap guard takes a tap once the buttons have settled
    await page.click('[data-task-root] form.answer button[value="Yes"]');
    assert.deepEqual(await waitLanded('Yes'), [second]);
    await page.waitForTimeout(2500);
    assert.equal(await onScreen(), second, 'a draft in the box holds the task');
    assert.equal(await page.inputValue(box), `half typed note for ${second}`, 'the draft is still there');
    await page.fill(box, '');
    await page.click(next);
    const third = await movedFrom(second);

    // 3. A tap with an empty box stays too: Done here shows and Next moves on.
    await page.waitForSelector('[data-task-root] form.answer button[value="No"]');
    assert.ok(!(await page.isVisible(doneMark)), 'a task that still needs the owner is not marked done');
    await page.waitForTimeout(1200);
    await page.click('[data-task-root] form.answer button[value="No"]');
    assert.deepEqual(await waitLanded('No'), [third]);
    await page.waitForSelector(`${next}:visible`, { timeout: 5000 });
    await page.waitForTimeout(2500);
    assert.equal(await onScreen(), third, 'a tap never moves on by itself');
    assert.ok(await page.isVisible(doneMark));
    await page.click(next);
    const fourth = await movedFrom(third);
    assert.ok(![ 'SC-1', second, third ].includes(fourth), `moved on to one still waiting (${fourth})`);

    // 4. While words are being typed, this task leaves Needs you, another joins, and the list
    // refreshes: the task on screen and the words stay, and the send goes to this task.
    await page.waitForSelector(box);
    await page.fill(box, 'typed while the list moved');
    ctx.tasks.update(fourth, { status: 'working', summary: 'Agent took it back' });
    ctx.tasks.update('SC-1', { status: 'needs_you', needs: 'Back again', options: ['Yes', 'No'] });
    await page.waitForTimeout(3000);
    assert.equal(await onScreen(), fourth);
    assert.equal(await page.inputValue(box), 'typed while the list moved');
    await page.click('[data-task-root] form.composer .send');
    assert.deepEqual(await waitLanded('typed while the list moved'), [fourth]);
    await page.waitForTimeout(2000);
    assert.equal(await onScreen(), fourth);

    // 5. A tap whose move-on is still being worked out when the owner starts typing: it stays.
    const fifth = ['SC-2', 'SC-3', 'SC-4', 'SC-5'].find((r) => ![second, third, fourth].includes(r));
    await page.goto(`${base}/t/${fifth}`);
    await page.waitForSelector('[data-task-root] form.answer button[value="Yes"]');
    await page.route('**/queue?**', async (route) => {
      await new Promise((r) => setTimeout(r, 1200));
      await route.continue();
    });
    await page.waitForTimeout(1200);
    await page.click('[data-task-root] form.answer button[value="Yes"]');
    await page.waitForTimeout(200);
    await page.fill(box, 'started typing after the tap');
    await page.waitForTimeout(3000);
    assert.equal(await onScreen(), fifth, 'typing after a tap cancels the move on');
    assert.equal(await page.inputValue(box), 'started typing after the tap');
    await page.unroute('**/queue?**');

    // 6. The last one: Done here says nothing else needs the owner, and Back to list goes home.
    for (const r of ['SC-1', 'SC-2', 'SC-3', 'SC-4', 'SC-5']) if (r !== fifth) ctx.tasks.update(r, { status: 'working', summary: 'Agent has it' });
    await page.goto(`${base}/t/${fifth}`);
    await page.fill(box, '');
    ctx.tasks.update(fifth, { status: 'needs_you', needs: 'Last one', options: ['Yes', 'No'] });
    await page.goto(`${base}/t/${fifth}`);
    await page.waitForSelector('[data-task-root] form.answer button[value="No"]');
    await page.waitForTimeout(1200);
    await page.click('[data-task-root] form.answer button[value="No"]');
    await page.waitForSelector(`${next}:visible`, { timeout: 5000 });
    assert.equal((await page.textContent(`${next} [data-next-l]`)).trim(), 'Back to list');
    assert.equal((await page.textContent('[data-task-root] [data-qrun-n]')).trim(), 'Nothing else needs you');
    assert.equal(await onScreen(), fifth);
    await page.click(next);
    await page.waitForFunction(() => !document.querySelector('[data-task-root]') || location.pathname === '/', null, { timeout: 10000 });
    await context.close();
  });
}
