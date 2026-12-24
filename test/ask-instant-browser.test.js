/* global document, window, getComputedStyle */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createAsk } from '../src/ask.js';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { pageReady, quiet, setup, until } from './helpers.js';

// The Ask box through the real page: sending makes the task at once, the box is clear for the next
// one, the card links to the task, and nothing moves the owner off what they are doing.
const CHROME = ['/usr/bin/google-chrome', '/usr/bin/chromium-browser'].find((p) => fs.existsSync(p));
const shots = process.env.SHOTS_DIR || '';

for (const [size, viewport, touch] of [['computer', { width: 1280, height: 800 }, false], ['phone', { width: 390, height: 780 }, true]]) {
  test(`Ask box, ${size}: the task and its link are there at once, and the link follows it`, { skip: !CHROME && 'no Chrome', timeout: 90000 }, async (t) => {
    const { db, adapter, tasks } = setup();
    adapter.stopRun = async (id) => ((adapter.status[id] = { status: 'cancelled' }), {});
    const ask = createAsk({ db, adapter, tasks, baseUrl: 'https://app.test', log: quiet, pollMs: 20 });
    const existing = await tasks.create({ brand: 'SC', title: 'Banner reprint', brief: 'b', start: false });
    db.prepare('UPDATE tasks SET created_at = created_at - 60000 WHERE ref = ?').run(existing.ref);
    const server = createApp({ db, tasks, adapter, ask, mcpToken: 'secret', log: quiet }).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    t.after(() => (ask.stop(), tasks.stop(), server.closeAllConnections(), server.close()));
    const { chromium } = await import('playwright-core');
    const browser = await chromium.launch({ executablePath: CHROME });
    t.after(() => browser.close());
    const page = await (await browser.newContext({ viewport, ...(touch ? { isMobile: true, hasTouch: true } : {}) })).newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const base = `http://127.0.0.1:${server.address().port}`;
    await page.goto(base);
    await pageReady(page);
    const send = async (text) => {
      await page.fill('form.ask textarea', text);
      await page.click('form.ask .send');
    };
    const card = (text) => page.locator('.ask-msg').filter({ hasText: text });
    const askOf = (text) => db.prepare('SELECT * FROM asks WHERE text = ?').get(text);
    const written = (words) => page.waitForFunction((w) => document.querySelector('[data-task-root] .composer textarea')?.value === w, words, { timeout: 10000 });
    const shot = (name) => shots && page.screenshot({ path: path.join(shots, `${size}-${name}.png`) });

    // Two in a row, with the assistant not having touched either.
    await send('Order new lanyards for the spring show');
    await card('lanyards').locator('.ask-open[data-task="ASK-1"]').waitFor({ timeout: 3000 });
    assert.equal(await page.inputValue('form.ask textarea'), '', 'the box is clear');
    await send('The banner needs the new logo too');
    await card('banner needs').locator('.ask-open[data-task="ASK-2"]').waitFor({ timeout: 3000 });
    assert.equal(await page.locator('.ask-msg').count(), 2);
    await page.locator('[data-live-list] a[data-task="ASK-1"]').first().waitFor({ state: 'attached', timeout: 5000 });
    await page.waitForTimeout(400);
    await shot('1-sent');

    // Filed in the background: each link follows its task, one new, one that was already there.
    await tasks.create({ brand: 'SC', title: 'Lanyards for the spring show', brief: 'b', start: false, ask: askOf('Order new lanyards for the spring show').id });
    const second = askOf('The banner needs the new logo too').id;
    await tasks.message(existing.ref, 'The banner needs the new logo too', { via: 'Ask box' });
    tasks.linkAskMessage(second, existing.ref);
    await card('lanyards').locator('.ask-open[data-task="SC-2"]').waitFor({ timeout: 5000 });
    await card('banner needs').locator(`.ask-open[data-task="${existing.ref}"]`).waitFor({ timeout: 5000 });
    assert.match(await card('banner needs').innerText(), /Added to Banner reprint/);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM tasks').get().n, 2, 'no duplicate');
    await shot('2-filed');
    assert.equal(new URL(page.url()).pathname, '/', 'still where they were');
    assert.equal(await page.locator('#detail [data-task-root]').count(), 0, 'nothing opened by itself');
    if (touch) {
      const h = await page.locator('.ask-open').first().evaluate((el) => el.getBoundingClientRect().height);
      assert.ok(h >= 44, `the link is a full tap target (${h}px)`);
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.ask-open, .ask-msg .status span')].filter((e) => getComputedStyle(e).overflow !== 'hidden' && e.scrollWidth > e.clientWidth + 1).length), 0, 'nothing cut off');

    // Pressing the link is what goes there.
    await card('lanyards').locator('.ask-open').click();
    await page.waitForSelector('[data-task-root][data-ref="SC-2"]', { timeout: 10000 });
    await page.goto(base);

    // Opened while it is still being filed: the page follows the task, with what is being written.
    await send('Find a printer in Leeds');
    await page.locator('.ask-open[data-task="ASK-3"]').click();
    await page.waitForSelector('[data-task-root][data-ref="ASK-3"]', { timeout: 10000 });
    assert.match(await page.locator('[data-part="thread"]').innerText(), /Finding where this belongs/);
    // It shows that something is happening: marks with a size, moving.
    const marks = await page.locator('[data-part="thread"] > li', { hasText: 'Finding where this belongs' }).evaluate((li) => [...li.querySelectorAll('i')].map((i) => ({ w: i.offsetWidth, h: i.offsetHeight, inline: getComputedStyle(i).display === 'inline', moving: i.getAnimations().some((a) => a.playState === 'running') })));
    assert.ok(marks.length && marks.every((m) => m.w >= 5 && m.h >= 5 && !m.inline && m.moving), JSON.stringify(marks));
    await shot('3-open-while-filing');
    await page.fill('[data-task-root] .composer textarea', 'Half a thought');
    await tasks.create({ brand: 'SC', title: 'Leeds printer', brief: 'b', start: false, ask: askOf('Find a printer in Leeds').id });
    await page.waitForSelector('[data-task-root][data-ref="SC-3"]', { timeout: 10000 });
    assert.equal(new URL(page.url()).pathname, '/t/SC-3');
    assert.equal(await page.inputValue('[data-task-root] .composer textarea'), 'Half a thought');
    await page.waitForFunction(() => document.querySelector('.task-top')?.innerText.includes('Leeds printer'));
    await page.waitForFunction(() => !document.querySelector('[data-part="thread"]').innerText.includes('Finding where'));
    await page.reload();
    await page.waitForSelector('[data-task-root][data-ref="SC-3"]');
    await written('Half a thought'); // and through a reload
    await page.fill('[data-task-root] .composer textarea', '');
    // The same for one put into another task: that task opens, with the words.
    await page.goto(base);
    await send('Banner delivery date?');
    await page.locator('.ask-open[data-task="ASK-4"]').click();
    await page.waitForSelector('[data-task-root][data-ref="ASK-4"]', { timeout: 10000 });
    await page.fill('[data-task-root] .composer textarea', 'Or the week after');
    tasks.linkAskMessage(askOf('Banner delivery date?').id, existing.ref);
    await page.waitForSelector(`[data-task-root][data-ref="${existing.ref}"]`, { timeout: 10000 });
    await written('Or the week after');
    // One filed between the page being fetched and listening: it still ends up in the right place.
    await page.goto(base);
    await send('Coffee for the crew');
    await page.locator('.ask-open[data-task="ASK-5"]').waitFor();
    await page.route('**/t/ASK-5/live', async (route) => {
      if (askOf('Coffee for the crew').filed_ref === null) await tasks.create({ brand: 'SC', title: 'Crew coffee', brief: 'b', start: false, ask: askOf('Coffee for the crew').id });
      return route.continue();
    });
    await page.locator('.ask-open[data-task="ASK-5"]').click();
    await page.waitForSelector('[data-task-root][data-ref="SC-4"]', { timeout: 10000 });
    await page.goto(base);

    // The server can't be reached: the words stay, through a reload, and go once.
    let down = true;
    await page.route('**/ask', (route) => (down ? route.abort('internetdisconnected') : route.continue()));
    await send('Never lose this');
    await card('Never lose this').locator('.ask-retry').waitFor({ timeout: 5000 });
    await shot('4-offline');
    await page.reload();
    await card('Never lose this').locator('.ask-retry').waitFor({ timeout: 5000 });
    down = false;
    await card('Never lose this').locator('.ask-retry').click();
    await card('Never lose this').locator('.ask-open').waitFor({ timeout: 5000 });
    // The answer to a send is lost and the page reloaded: sent again, still one task.
    await page.unroute('**/ask');
    await page.route('**/ask', async (route) => (await route.fetch(), undefined));
    await send('Answer lost on the way');
    await until(() => askOf('Answer lost on the way'));
    await page.unroute('**/ask');
    await page.reload();
    await card('Answer lost').locator('.ask-open').waitFor({ timeout: 8000 });
    for (const words of ['Never lose this', 'Answer lost on the way']) assert.equal(db.prepare('SELECT COUNT(*) n FROM tasks WHERE request = ?').get(words).n, 1, words);
    assert.ok(getTask(db, 'ASK-6'));
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('asks')).some((c) => c.state === 'sending')), false);
    assert.deepEqual(errors, []);
  });
}
