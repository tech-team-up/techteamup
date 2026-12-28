/* global document, location */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { ensureTag, getTask } from '../src/db.js';
import { projectOf, projectSet } from '../src/projects.js';
import { pageReady, quiet, setup, until } from './helpers.js';

// The menu, names typed in place, adding and Undo, as a person uses them (public/manage.js).
test('managing things where they are seen, on a computer and a phone', { timeout: 120_000 }, async (t) => {
  const { db, tasks, adapter } = setup();
  const shop = ensureTag(db, 'Shop', 'brand').brand_id;
  ensureTag(db, 'Yard', 'brand');
  projectSet(db, { name: 'Bikes', brand: 'Shop' });
  projectSet(db, { name: 'Repairs', brand: 'Yard' });
  const { ref } = await tasks.create({ brand: 'Shop', project: 'Bikes', title: 'Order saddles', brief: 'b', start: false });
  const app = createApp({ db, tasks, adapter, log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(async () => {
    await browser.close();
    tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const errors = [];
  const open = async (opts, path) => {
    const page = await (await browser.newContext({ serviceWorkers: 'block', ...opts })).newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(base + path);
    await pageReady(page);
    return page;
  };
  const entry = (page, name) => page.locator('.mi-m [role=menuitem]', { hasText: name }).first();

  const pc = await open({ viewport: { width: 1280, height: 800 } }, `/t/${ref}`);
  // The title, by clicking it; Escape leaves it alone.
  await pc.locator('h1[data-title]').click();
  await pc.keyboard.type('Something else');
  await pc.keyboard.press('Escape');
  assert.equal(await pc.locator('h1[data-title]').innerText(), 'Order saddles');
  await pc.locator('h1[data-title]').click();
  await pc.keyboard.type('Order ten saddles');
  await pc.keyboard.press('Enter');
  await until(() => getTask(db, ref).title === 'Order ten saddles');
  // Its project opens from its label; it moves from the menu.
  assert.equal(await pc.locator('.task-tags a.k-ref').getAttribute('href'), '/projects/bikes');
  await pc.locator('.task-head [data-menu]').click();
  await entry(pc, 'Move to a project').click();
  await pc.locator('.mi-m input').fill('repa');
  await pc.keyboard.press('Enter');
  await until(() => projectOf(db, 'task', getTask(db, ref).id).name === 'Repairs');
  await pc.locator('.mi-toast', { hasText: 'Moved to Repairs' }).getByRole('button', { name: 'Undo' }).click();
  await until(() => projectOf(db, 'task', getTask(db, ref).id).name === 'Bikes');
  // A right-click in the list, with the arrow keys kept to the menu.
  await pc.goto(`${base}/?tab=working`);
  await pageReady(pc);
  await pc.locator(`a[data-task="${ref}"]`).first().click({ button: 'right' });
  await entry(pc, 'Rename').waitFor();
  await pc.keyboard.press('ArrowDown');
  assert.match(await pc.evaluate(() => document.activeElement.innerText), /Move to a project/);
  await entry(pc, 'Delete').click();
  await until(() => getTask(db, ref).deleted_at);
  await pc.waitForFunction((r) => ![...document.querySelectorAll(`a[data-task="${r}"]`)].some((a) => a.offsetParent), ref);
  await pc.locator('.mi-toast', { hasText: 'Task deleted' }).getByRole('button', { name: 'Undo' }).click();
  await until(() => !getTask(db, ref).deleted_at);
  // A project, typed into the sidebar.
  const row = pc.locator(`.side [data-ws-id="${shop}"] > .mi-row`);
  await row.hover();
  await row.locator('[data-add=project]').click();
  await pc.keyboard.type('Helmets');
  await pc.keyboard.press('Enter');
  await pc.waitForURL(/\/projects\/helmets$/);
  assert.match(await pc.locator('.mi-toast', { hasText: 'Helmets' }).innerText(), /Helmets added/);

  // On a phone the same menu is a sheet from the bottom, opened from the ... that is always there.
  const phone = await open({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }, '/w/shop');
  await phone.locator('.ws-headline [data-menu]').tap();
  await entry(phone, 'Rename').waitFor();
  const box = await phone.locator('.mi-m').boundingBox();
  assert.ok(Math.abs(box.y + box.height - 844) <= 1 && box.width === 390, JSON.stringify(box));
  await entry(phone, 'Rename').tap();
  await phone.locator('.mi-m input').fill('Bike shop');
  await phone.locator('.mi-m .btn').tap();
  await phone.waitForFunction(() => location.pathname === '/w/bike-shop');
  assert.deepEqual(errors, []);
});
