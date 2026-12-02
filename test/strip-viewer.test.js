/* global document, window, innerWidth, innerHeight, location */
// A picture in a card's thumbnail strip opens in the viewer over the list, and only
// that: the task doesn't open behind it. The strip's pictures are the set its arrows go through,
// and the X, Esc, a tap on the dark space and the phone's Back all close it, leaving the list as
// it was.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { chromium } from 'playwright-core';
import { createFiles } from '../src/files.js';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { thumbStrip } from '../src/views.js';
import { quiet, setup } from './helpers.js';

async function listen(t, app) {
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

const png = (bg) => sharp({ create: { width: 800, height: 600, channels: 3, background: bg } }).png().toBuffer();

test('a strip thumbnail is a viewer item for its own file, the strip its set', () => {
  const html = thumbStrip(['aaaaaaaaaaaa', 'bbbbbbbbbbbb']);
  assert.match(html, /^<span class="strip" data-viewer-scope>/);
  assert.match(html, /<img src="\/files\/aaaaaaaaaaaa\/thumb" alt="" loading="lazy" data-fid="aaaaaaaaaaaa" data-viewer data-kind="image" data-src="\/files\/aaaaaaaaaaaa">/);
});

for (const [label, viewport] of [['desktop', { width: 1440, height: 900 }], ['phone', { width: 412, height: 915 }]]) {
  test(`a card's thumbnails open the picture, not the task (${label})`, { timeout: 90000 }, async (t) => {
    const ctx = setup();
    t.after(() => ctx.tasks.stop());
    const files = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-sv-')), fetcher: null, log: quiet });
    const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, files, mcpToken: 'secret', log: quiet });
    const base = await listen(t, app);
    await ctx.tasks.create({ brand: 'SC', title: 'Customer stand photos', brief: 'Ask to use them.', start: false });
    const task = getTask(ctx.db, 'SC-1');
    const up = async (name, bg) => (await fetch(`${base}/t/SC-1/upload?name=${name}`, { method: 'PUT', headers: { 'Content-Type': 'image/png' }, body: await png(bg) })).json();
    const a = await up('stand-one.png', '#d33');
    const b = await up('stand-two.png', '#3d3');
    const c = await up('stand-three.png', '#33d');
    files.claim([a.id, b.id, c.id], task.id);
    await ctx.tasks.update('SC-1', { status: 'needs_you', needs: 'Approve 4 short follow-ups', options: ['Approve', 'Decline'] });
    ctx.db.prepare('UPDATE tasks SET recent_files = ?, strip_at = ? WHERE id = ?').run(JSON.stringify([a.id, b.id, c.id]), Date.now(), task.id);

    const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport, ...(label === 'phone' ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}) });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${base}/`);
    await page.evaluate(() => (window.__same = 1));
    const viewer = page.locator('.viewer');
    const thumb = (id) => page.locator(`.card .strip img[data-fid="${id}"]`);
    const stillHere = async (how) => {
      await viewer.waitFor({ state: 'detached' });
      assert.equal(new URL(page.url()).pathname, '/', `${how}: still on the list`);
      assert.equal(await page.evaluate(() => window.__same), 1, `${how}: the page was not reloaded`);
      assert.equal(await page.locator('#detail [data-task-root]').count(), 0, `${how}: the task did not open`);
    };
    const tap = (loc) => (label === 'phone' ? loc.tap() : loc.click());

    // 1. The middle picture: viewer over the list, its name, 2 of 3, the full picture (same origin).
    await tap(thumb(b.id));
    await viewer.waitFor();
    await page.waitForFunction((id) => document.querySelector(`.v-stage img[src="/files/${id}"]`)?.naturalWidth === 800, b.id);
    assert.equal(await page.locator('.v-count').innerText(), '2 of 3 files');
    await page.waitForFunction(() => document.querySelector('.v-name')?.textContent === 'stand-two.png');
    assert.equal(new URL(page.url()).pathname, '/', 'the task did not open behind it');
    assert.equal(await page.locator('#detail [data-task-root]').count(), 0, 'no task in the pane');
    // On top of everything: the viewer is what is at the middle of the screen and at the X.
    const onTop = await page.evaluate(() => {
      const at = (x, y) => document.elementFromPoint(x, y)?.closest('.viewer') != null;
      const x = document.querySelector('.v-x').getBoundingClientRect();
      return at(innerWidth / 2, innerHeight / 2) && at(x.left + x.width / 2, x.top + x.height / 2);
    });
    assert.ok(onTop, 'nothing sits over the viewer');

    // 2. Moving between the strip's pictures: arrow key (desktop) or swipe (phone), ends don't wrap.
    if (label === 'phone') {
      const box = await page.locator('.v-stage img').boundingBox();
      const cdp = await page.context().newCDPSession(page);
      const y = box.y + box.height / 2;
      const swipe = async (x0, x1) => {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x0, y }] });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x1, y }] });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      };
      await swipe(320, 80);
      await page.waitForFunction(() => document.querySelector('.v-count').textContent === '3 of 3 files');
      await swipe(80, 320);
      await swipe(80, 320);
    } else {
      await page.keyboard.press('ArrowRight');
      await page.waitForFunction(() => document.querySelector('.v-count').textContent === '3 of 3 files');
      await page.locator('.v-prev').click();
      await page.keyboard.press('ArrowLeft');
    }
    await page.waitForFunction(() => document.querySelector('.v-count').textContent === '1 of 3 files');
    await page.waitForFunction((id) => document.querySelector(`.v-stage img[src="/files/${id}"]`), a.id);
    // The prev/next buttons, on a phone too (at the bottom corners), the first picture has no prev.
    assert.ok(await page.locator('.v-prev').isHidden(), 'no prev on the first picture');
    await tap(page.locator('.v-next'));
    await page.waitForFunction(() => document.querySelector('.v-count').textContent === '2 of 3 files');
    await tap(page.locator('.v-prev'));
    await page.waitForFunction(() => document.querySelector('.v-count').textContent === '1 of 3 files');

    // 3. The X.
    await tap(page.locator('.v-x'));
    await stillHere('X');

    // 4. Esc (desktop) / a tap on the dark space (both).
    await tap(thumb(c.id));
    await viewer.waitFor();
    if (label === 'desktop') {
      await page.keyboard.press('Escape');
      await stillHere('Esc');
      await thumb(a.id).click();
      await viewer.waitFor();
    }
    await page.mouse.click(8, viewport.height - 8);
    await stillHere('backdrop');

    // 5. The phone's / browser's Back closes the picture, and only that.
    await tap(thumb(a.id));
    await viewer.waitFor();
    await page.goBack();
    await stillHere('Back');

    // 6. The card itself still opens the task.
    await tap(page.locator('.card .card-title').first());
    await page.waitForFunction(() => document.querySelector('[data-task-root]') || /\/t\//.test(location.pathname));
    assert.deepEqual(errors, []);
  });
}

test('a picture that cannot be loaded says so in the viewer, not a broken image', { timeout: 60000 }, async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const files = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-sv-')), fetcher: null, log: quiet });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, files, mcpToken: 'secret', log: quiet });
  const base = await listen(t, app);
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`${base}/`);
  await page.evaluate(async () => {
    const { openViewer } = await import(document.querySelector('script[src*="app.js"]').src.replace(/app\.js.*$/, 'viewer.js'));
    openViewer([{ key: 'x', src: '/files/zzzzzzzzzzzz', kind: 'image', name: 'gone.png', id: 'zzzzzzzzzzzz' }], 0);
  });
  await page.waitForFunction(() => /can't be shown/.test(document.querySelector('.v-stage')?.textContent || ''));
  assert.equal(await page.locator('.v-stage img').count(), 0);
});
