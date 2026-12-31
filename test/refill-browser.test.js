/* global document, innerHeight */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { createAuth, setOwner } from '../src/auth.js';
import { createSecretBox } from '../src/secretbox.js';
import { createConnections } from '../src/connections.js';
import { pageReady, quiet, setup } from './helpers.js';

const PW = 'correct horse battery staple';

// A refused settings form came back empty, with the reason at the top of a page several screens long.
test('a refused settings form keeps what was typed and says why beside its button; a saved one says so on its card', { timeout: 120000 }, async (t) => {
  const ctx = setup();
  await setOwner(ctx.db, 'owner@example.test', PW);
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 1 });
  const connections = createConnections({ db: ctx.db, box: createSecretBox(Buffer.alloc(32, 9)), log: quiet });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, connections, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  let browser;
  t.after(async () => {
    await browser?.close();
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', timeout: 60_000 });
  const page = await (await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } })).newPage();
  const base = `http://127.0.0.1:${server.address().port}`;
  await page.goto(`${base}/login`);
  await page.fill('input[name=email]', 'owner@example.test');
  await page.fill('input[type=password]', PW);
  await Promise.all([page.waitForNavigation(), page.locator('form button').first().click()]);
  const send = async (form) => {
    await Promise.all([page.waitForNavigation(), page.locator(`${form} button`).last().click()]);
    await pageReady(page);
  };
  const seen = (sel) => page.locator(sel).evaluate((e) => {
    const r = e.getBoundingClientRect();
    return r.top >= 0 && r.bottom <= innerHeight;
  });

  // Email settings that don't work.
  await page.goto(`${base}/admin/connections?open=email`);
  await pageReady(page);
  const mail = 'form[action$="/connections/email"]';
  await page.locator(mail).evaluate((f) => (f.closest('details').open = true));
  await page.fill(`${mail} [name=host]`, '127.0.0.1');
  await page.fill(`${mail} [name=port]`, '1');
  await page.fill(`${mail} [name=from]`, 'tasks@example.test');
  await page.fill(`${mail} [name=password]`, 'not-to-be-kept');
  await send(mail);
  assert.match(await page.locator(`${mail} .set-err`).innerText(), /127\.0\.0\.1/);
  assert.ok(await seen(`${mail} .set-err`), 'the reason is on the screen');
  assert.equal(await page.inputValue(`${mail} [name=host]`), '127.0.0.1');
  assert.equal(await page.inputValue(`${mail} [name=from]`), 'tasks@example.test');
  assert.equal(await page.inputValue(`${mail} [name=password]`), '', 'a password is never kept');
  assert.equal(await page.evaluate(() => sessionStorage.getItem('ttu-typed')), null);

  // A person whose email is taken, then put right.
  await page.goto(`${base}/admin/people`);
  await pageReady(page);
  const add = 'form[action="/people"]';
  await page.fill(`${add} [name=name]`, 'Ben Marsh');
  await page.fill(`${add} [name=email]`, 'owner@example.test');
  await page.fill(`${add} [name=password]`, PW);
  await page.check(`${add} [name=agent]`);
  await send(add);
  assert.match(await page.locator(`${add} .set-err`).innerText(), /already has a login/);
  assert.equal(await page.inputValue(`${add} [name=name]`), 'Ben Marsh');
  assert.ok(await page.isChecked(`${add} [name=agent]`));
  assert.equal(await page.evaluate(() => document.activeElement.name), 'password');
  await page.fill(`${add} [name=email]`, 'ben@example.test');
  await page.fill(`${add} [name=password]`, PW);
  await send(add);
  const card = page.locator('.set-card:target');
  assert.match(await card.locator('.set-ok').innerText(), /^Added\..*sees nothing here until you tick it/);
  assert.ok(await seen('.set-card:target h2'), 'whose card it is can be read');
  await page.goto(`${base}/admin/people`);
  await pageReady(page);
  assert.equal(await page.locator('.set-msg').count(), 0, 'said once');

  // Removing someone asks first, with Cancel under the cursor.
  const gone = page.locator('.set-card', { hasText: 'ben@example.test' });
  const people = () => ctx.db.prepare("SELECT COUNT(*) FROM users WHERE email = 'ben@example.test'").pluck().get();
  await gone.locator('summary', { hasText: 'remove Ben Marsh' }).click();
  const ask = page.locator('dialog[open]');
  await gone.getByRole('button', { name: 'Remove Ben Marsh' }).click();
  assert.match(await ask.innerText(), /^Remove Ben Marsh\?\s+They are signed out at once/);
  await page.keyboard.press('Enter');
  await ask.waitFor({ state: 'detached' });
  assert.equal(people(), 1);
  await gone.getByRole('button', { name: 'Remove Ben Marsh' }).click();
  await Promise.all([page.waitForNavigation(), ask.getByRole('button', { name: 'Remove Ben Marsh' }).click()]);
  assert.equal(people(), 0);
});
