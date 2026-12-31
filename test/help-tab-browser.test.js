/* global document, innerWidth, getComputedStyle */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createAppFeedback } from '../src/appfeedback.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { createHelp } from '../src/help.js';
import { createApp } from '../src/server.js';
import { pageReady, quiet, setup, until } from './helpers.js';

// On a server someone else looks after (HELP_PRIVATE), Help & feedback is a tab on the right edge of every page,
// for staff as well as owners: on a phone the only other way in is inside the Account menu.
const PW = 'correct horse battery staple';
async function rig(t, { keepPrivate = true, tab = false } = {}) {
  const { db, tasks, adapter } = setup();
  await setOwner(db, 'owner@example.test', PW);
  const staff = await addPerson(db, { email: 'staff@example.test', name: 'Sam Lee', role: 'member', password: PW });
  const help = createHelp({ db, adapter, version: '1', keepPrivate, log: quiet, fetchImpl: async () => new Response('{}', { status: 500 }) });
  const feedback = tab ? createAppFeedback({ db, tasks, baseUrl: 'https://app.test', brand: 'Personal', log: quiet }) : null;
  const app = createApp({ db, tasks, adapter, help, feedback, auth: createAuth({ db, log: quiet, delayMs: 1 }), mcpToken: 'k', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const cookie = async (who) => (await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { Origin: base }, body: new URLSearchParams({ email: `${who}@example.test`, password: PW, next: '/' }) })).headers.get('set-cookie').split(';')[0];
  const page = async (who) => (await fetch(`${base}/`, { headers: { cookie: await cookie(who), accept: 'text/html' } })).text();
  return { db, help, staff, base, cookie, page };
}
const TAB = 'class="help-tab"';

test('the tab is there for owners and staff, and only where help is private', async (t) => {
  const on = await rig(t);
  for (const who of ['owner', 'staff']) assert.ok((await on.page(who)).includes(TAB), who);
  assert.ok(!(await (await fetch(`${on.base}/login`)).text()).includes(TAB), 'nobody is signed in to answer');
  const off = await rig(t, { keepPrivate: false });
  for (const who of ['owner', 'staff']) assert.ok(!(await off.page(who)).includes(TAB), who);
});

test('it never shares the edge with the Feedback tab', async (t) => {
  const { page } = await rig(t, { tab: true });
  const owner = await page('owner');
  assert.ok(owner.includes('feedback-tab.js') && !owner.includes(TAB));
  assert.ok((await page('staff')).includes(TAB), 'staff have no Feedback tab, so they get this one');
});

test('staff reach help and their answer from the tab, on a computer, a tablet and a phone', { timeout: 120_000 }, async (t) => {
  const { help, staff, base, cookie } = await rig(t);
  const [name, value] = (await cookie('staff')).split('=');
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', timeout: 30_000 });
  t.after(() => browser.close());
  const open = async (opts) => {
    const cx = await browser.newContext({ serviceWorkers: 'block', ...opts });
    await cx.addCookies([{ name, value, url: base }]);
    const page = await cx.newPage();
    await page.goto(`${base}/`);
    await pageReady(page);
    return page;
  };
  let sent = 0;
  for (const [width, height, touch] of [[1440, 900, false], [820, 1100, true], [412, 915, true], [360, 640, true]]) {
    const page = await open({ viewport: { width, height }, hasTouch: touch, isMobile: width < 500 });
    const tab = page.locator('.help-tab');
    const b = await tab.boundingBox();
    assert.ok(b && b.y >= 0 && b.y + b.height <= height && Math.round(b.x + b.width) === width, `${width}: on screen, at the edge`);
    const on = await page.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest('.help-tab'), { x: b.x + b.width / 2, y: b.y + b.height / 2 });
    assert.ok(on, `${width}: nothing lies over it`);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}: the page doesn't scroll sideways`);
    if (width >= 768) assert.ok(await page.evaluate(() => document.querySelector('.app').getBoundingClientRect().right <= document.querySelector('.help-tab').getBoundingClientRect().left), `${width}: it has its own strip`);
    await tab.click();
    await page.fill('.help-dlg textarea', `Where do I add a person? (${width})`);
    await page.click('[data-help-send]');
    await page.getByText('Thanks, support has it.').waitFor();
    sent += 1;
    assert.equal(help.inbox().length, sent);
    assert.match(help.inbox().at(-1).words, new RegExp(`\\(${width}\\)`));
    await page.context().close();
  }
  help.answer(help.inbox()[0].id, 'In Admin settings, under People.');
  const page = await open({ viewport: { width: 412, height: 915 }, hasTouch: true, isMobile: true });
  assert.equal(await page.locator('.help-tab .help-dot').count(), 1, 'an answer not read yet shows on the tab');
  await page.locator('.help-tab').click();
  await page.getByText('In Admin settings, under People.').waitFor();
  await until(() => help.unread(staff) === 0);
  await page.waitForFunction(() => !document.querySelector('.help-dot'));
  await page.locator('.help-x').click();
  // While something is being typed the keyboard is up, so the tab steps aside.
  await page.locator('form.ask textarea').focus();
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.help-tab')).display), 'none');
});
