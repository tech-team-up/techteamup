/* global document, innerWidth, getComputedStyle, caches */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createAppFeedback } from '../src/appfeedback.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { createHelp } from '../src/help.js';
import { createApp } from '../src/server.js';
import { pageReady, quiet, setup } from './helpers.js';

// The Feedback tab is on the right edge of every page of every install, for staff as well as owners, and sends something
// new. What they sent before, and the answers, are on /feedback.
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

test('the tab is there for owners and staff, whether reports go to support or to GitHub', async (t) => {
  const on = await rig(t);
  for (const who of ['owner', 'staff']) assert.ok((await on.page(who)).includes(TAB), who);
  assert.ok(!(await (await fetch(`${on.base}/login`)).text()).includes(TAB), 'nobody is signed in to answer');
  const off = await rig(t, { keepPrivate: false });
  for (const who of ['owner', 'staff']) assert.ok((await off.page(who)).includes(TAB), who);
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
  for (const size of [{ width: 412, height: 915 }, { width: 1440, height: 900 }]) {
    const p = await open({ viewport: size, hasTouch: size.width < 500, isMobile: size.width < 500 });
    for (const at of ['/feedback', `/feedback/${help.mine(staff).at(-1).id}`]) {
      await p.goto(base + at);
      await pageReady(p);
      assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${at} at ${size.width}`);
      if (process.env.SHOTS_DIR) await p.screenshot({ path: `${process.env.SHOTS_DIR}/${at.replace(/\W+/g, '-')}-${size.width}.png` });
    }
    await p.context().close();
  }
  const page = await open({ viewport: { width: 412, height: 915 }, hasTouch: true, isMobile: true });
  assert.equal(await page.locator('.help-tab .help-dot').count(), 1, 'an answer not read yet shows on the tab');
  await page.locator('.help-tab').click();
  const past = page.locator('.help-past');
  if (process.env.SHOTS_DIR) await page.screenshot({ path: `${process.env.SHOTS_DIR}/popup-412.png` });
  assert.ok(!(await page.locator('.help-dlg').innerText()).includes('Where do I add'), 'the panel lists nothing they sent before');
  await page.fill('.help-dlg textarea', 'Half written');
  assert.equal(await past.isVisible(), false, 'no way off the page with words in the box');
  await page.fill('.help-dlg textarea', '');
  await past.locator('a').click();
  await page.locator('.row.unseen').first().click();
  await page.getByText('In Admin settings, under People.').waitFor();
  assert.equal(help.unread(staff), 0);
  assert.equal(await page.locator('.help-dot').count(), 0);
  // Writing back: a reply that doesn't get through keeps its words.
  await page.fill('#fb-reply', 'I can’t see People');
  await page.route('**/reply', (r) => r.abort(), { times: 1 });
  await page.getByRole('button', { name: 'Send reply' }).click();
  await page.locator('.fb-reply .help-err').waitFor();
  assert.equal(await page.inputValue('#fb-reply'), 'I can’t see People');
  await page.getByRole('button', { name: 'Send reply' }).click();
  await page.locator('.fb-thread').getByText('I can’t see People').waitFor();
  assert.equal(help.inbox().find((r) => r.reply).words, 'I can’t see People');
  if (process.env.SHOTS_DIR) await page.screenshot({ path: `${process.env.SHOTS_DIR}/ticket-412.png` });
  // The reply got there and its answer was lost: the same words again are there once, and changed words go as well.
  const lost = async (r) => {
    assert.equal(await page.evaluate(() => document.querySelector('#fb-reply').readOnly), true, 'nothing is typed while it goes');
    await r.fetch();
    await r.abort();
  };
  for (const then of ['Same words', 'Other words']) {
    await pageReady(page);
    await page.fill('#fb-reply', 'Same words');
    await page.route('**/reply', lost, { times: 1 });
    await page.getByRole('button', { name: 'Send reply' }).click();
    await page.locator('.fb-reply .help-err').waitFor();
    assert.equal(await page.evaluate(() => document.querySelector('#fb-reply').readOnly), false);
    if (then !== 'Same words') await page.fill('#fb-reply', then);
    await Promise.all([page.waitForEvent('load'), page.getByRole('button', { name: 'Send reply' }).click()]);
  }
  assert.deepEqual(help.inbox().find((r) => r.reply).parts.map((x) => x.words), ['I can’t see People', 'Same words', 'Same words', 'Other words']);
  assert.equal(await page.evaluate(async () => (await Promise.all((await caches.keys()).map(async (k) => (await (await caches.open(k)).keys()).map((r) => r.url)))).flat().filter((u) => u.includes('/feedback')).filter((u) => !u.includes('/static/')).length), 0, 'no copy is kept on the device');
  // Sent from the list: it is there when the panel closes.
  await page.goto(`${base}/feedback`);
  await pageReady(page);
  await page.getByRole('button', { name: 'Send feedback' }).first().click();
  await page.fill('.help-dlg textarea', 'Sent from the list');
  await page.click('[data-help-send]');
  await page.getByText('Thanks, support has it.').waitFor();
  await page.click('.help-state [data-help-close]');
  await page.locator('.fb-page').getByText('Sent from the list').waitFor();
  await page.goto(`${base}/`);
  await pageReady(page);
  // While something is being typed the keyboard is up, so the tab steps aside.
  await page.locator('form.ask textarea').focus();
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.help-tab')).display), 'none');
});

test('where the Feedback tab files a task, /feedback lists the tasks, and its button opens that tab', { timeout: 60_000 }, async (t) => {
  const { db, base, cookie } = await rig(t, { keepPrivate: false, tab: true });
  const c = await cookie('owner');
  const r = await (await fetch(`${base}/api/feedback`, { method: 'POST', headers: { cookie: c, Origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ message: 'The list jumps' }) })).json();
  db.prepare("INSERT INTO help_reports (user_id, kind, words, title, status, url, created_at) VALUES ((SELECT id FROM users WHERE email = 'owner@example.test'), 'idea', 'Weeks', 'Group by week', 'posted', 'https://github.com/x/y/issues/1', 5)").run();
  const get = async (who) => (await fetch(`${base}/feedback`, { headers: { cookie: await cookie(who), accept: 'text/html' } })).text();
  const html = await get('owner');
  assert.match(html, new RegExp(`href="/t/${r.ref}"[^]*?The list jumps`));
  assert.match(html, /href="https:\/\/github.com\/x\/y\/issues\/1" target="_blank"/);
  const other = await addPerson(db, { email: 'two@example.test', name: 'Two', role: 'admin', password: PW });
  assert.ok(other && !(await get('two')).includes('The list jumps'), 'another admin can open the task, and it is still not theirs here');
  const staff = await get('staff');
  assert.ok(!staff.includes('The list jumps') && !staff.includes('Group by week'), 'each person has their own');
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', timeout: 30_000 });
  t.after(() => browser.close());
  const cx = await browser.newContext({ serviceWorkers: 'block' });
  const [name, value] = c.split('=');
  await cx.addCookies([{ name, value, url: base }]);
  const page = await cx.newPage();
  await page.goto(`${base}/feedback`);
  await pageReady(page);
  await page.locator('[data-feedback-open]').click();
  await page.locator('.fbt-panel').waitFor();
  if (process.env.SHOTS_DIR) await page.screenshot({ path: `${process.env.SHOTS_DIR}/ours-1280.png` });
});
