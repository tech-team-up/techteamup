/* global document, getComputedStyle, location */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { projectSet } from '../src/projects.js';
import { quiet, setup } from './helpers.js';
import { threadHtml, whatLines } from '../src/views.js';

// A project in a real browser: it opens at its own name, a task opened from it takes the chat's place
// while the project stays, and Back, Close, a reload and the phone's back arrow all return to it. A
// workspace's name and tabs sit in one place on every one of its views.
async function start(t, opts) {
  const ctx = setup();
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(async () => {
    await browser.close();
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  for (let i = 0; i < 12; i++) projectSet(ctx.db, { name: `Project ${i}`, brand: 'HC', ongoing: true, state: 'Something under way' });
  projectSet(ctx.db, { name: 'Zebra crossing', brand: 'HC', ongoing: true, state: 'Two quotes in' });
  for (const title of ['Get a third quote', 'Paint the lines', 'Book the closure']) await ctx.tasks.create({ brand: 'HC', project: 'Zebra crossing', title, brief: 'b', start: false });
  const context = await browser.newContext({ serviceWorkers: 'block', ...opts });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  return { ctx, page, errors, base: `http://127.0.0.1:${server.address().port}` };
}
const at = (page) => page.evaluate(() => location.pathname + location.search);
const until = async (fn, what) => {
  const end = Date.now() + 15000;
  while (!(await fn().catch(() => false))) {
    if (Date.now() > end) assert.fail(`waited 15 s for: ${what}`);
    await new Promise((r) => setTimeout(r, 60));
  }
};

test('on a computer a project opens at its name and stays while its tasks open beside it', { timeout: 120000 }, async (t) => {
  const { page, errors, base } = await start(t, { viewport: { width: 1440, height: 800 } });
  const P = '/projects/zebra-crossing';
  await page.goto(`${base}/w/harbour-coffee`);
  await page.locator(`.side a[href="${P}"]`).click(); // unfolded, since its workspace is the page on screen
  await until(async () => (await at(page)) === P, 'the project');
  assert.equal(await page.evaluate(() => document.querySelector('.col-list').scrollTop), 0);
  assert.ok((await page.locator('.place-head h1').boundingBox()).y < 80);
  assert.deepEqual(await page.locator('.side .nav-item.on').allInnerTexts(), ['Zebra crossing']);

  const rows = page.locator('.project a.row[data-task]');
  const [one, two] = [await rows.nth(0).getAttribute('data-task'), await rows.nth(1).getAttribute('data-task')];
  const beside = (ref) => page.locator(`#beside [data-task-root][data-ref="${ref}"]`);
  await rows.nth(0).click();
  await beside(one).waitFor();
  assert.equal(await at(page), `${P}?open=${one}`);
  assert.ok(await page.locator('.place-head h1').isVisible());
  assert.ok(!(await page.locator('.chat-split > .task').isVisible()), 'the chat gives way');
  await rows.nth(1).click();
  await beside(two).waitFor();
  await page.goBack();
  await beside(one).waitFor();
  await page.reload();
  await beside(one).waitFor();
  await page.goBack();
  await until(async () => (await at(page)) === P && !(await page.locator('#beside').isVisible()), 'Back to the project alone');
  await rows.nth(0).click();
  await beside(one).waitFor();
  await page.locator('[data-beside-close]').click();
  await until(async () => (await at(page)) === P && (await page.locator('.chat-split > .task').isVisible()), 'Close puts the chat back');

  const spots = [];
  for (const u of ['/w/harbour-coffee', '/?tags=harbour-coffee', '/processes?tags=harbour-coffee', '/routines?tags=harbour-coffee']) {
    await page.goto(base + u);
    const [h, tabs] = [await page.locator('.place-head h1').boundingBox(), await page.locator('.place-tabs').boundingBox()];
    spots.push([h.x, h.y, tabs.x, tabs.y].map(Math.round).join());
  }
  assert.equal(new Set(spots).size, 1, `the name and tabs never move: ${spots.join(' | ')}`);
  // Its Tasks open on a list with something in it, and the number on the tab is what the lists hold.
  await page.goto(`${base}/?tags=harbour-coffee`);
  assert.ok((await page.locator('.tabpanel:not([hidden]) a.row').count()) > 0);
  assert.equal(await page.locator('[data-tab=working]').getAttribute('aria-selected'), 'true');
  assert.equal(await page.locator('.place-tabs [aria-current] .tab-n').innerText(), '3');
  assert.deepEqual(errors, []);
});

test('on a phone a project is its own page, its chat a tab, and a task goes back to it', { timeout: 120000 }, async (t) => {
  const { page, errors, base } = await start(t, { viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });
  const P = '/projects/zebra-crossing';
  await page.goto(base + P);
  assert.ok(await page.locator('.project h1').isVisible());
  assert.ok(!(await page.locator('.chatview').isVisible()));
  await page.locator('.tab-chat').tap();
  await until(async () => (await at(page)) === `${P}/chat`, 'its chat');
  await page.locator('.task-head > .back').tap();
  await until(async () => (await at(page)) === P, 'back to the project');
  await page.locator('.project a.row[data-task]').first().tap();
  await until(async () => /^\/t\//.test(await at(page)), 'the task');
  await until(async () => (await page.locator('.task-head > .back').getAttribute('href')) === P, 'the arrow points at the project');
  await page.locator('.task-head > .back').tap();
  await until(async () => (await at(page)) === P, 'back to the project from the task');
  assert.deepEqual(errors, []);
});

test("the assistant's lists show as lists, every item, and the words around them keep their lines", () => {
  const said = (text) => threadHtml([{ type: 'assistant', text, ts: 1 }]).match(/<div class="bubble">([\s\S]*?)<\/div>/)[1];
  assert.equal(said('Three things:\n- one\n- two\n  - inner\n- three\nThen - a dash.'), 'Three things:\n<span class="li">one</span><span class="li">two</span><span class="li li-2">inner</span><span class="li">three</span>Then - a dash.');
  assert.equal(said('- one\n\n- two\n\nAfter'), '<span class="li">one</span><span class="li">two</span>\nAfter');
  assert.match(said('See [the plan](https://example.com/plan) now'), /See <a href="https:\/\/example\.com\/plan"[^>]*>the plan<\/a> now/);
});

test('the five status tabs, and a long card keeps its answer in view on a phone', { timeout: 120000 }, async (t) => {
  const { ctx, page, errors, base } = await start(t, { viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });
  const [a, b] = ctx.db.prepare('SELECT ref FROM tasks ORDER BY id LIMIT 2').all().map((r) => r.ref);
  const text = Array.from({ length: 40 }, (_, i) => `Line ${i} of what a yes will do, in enough words to wrap on a phone.`).join('\n\n');
  ctx.db.prepare("UPDATE tasks SET status = 'needs_you', needs = 'Send it?', action = 'Send the quote', context = ? WHERE ref = ?").run(text, a);
  ctx.db.prepare("UPDATE tasks SET status = 'waiting' WHERE ref = ?").run(b);
  // An address or a remembered choice from when All open and Runs were tabs lands on a tab there is.
  await page.goto(`${base}/?tab=open`);
  assert.deepEqual(await page.locator('.status-tabs .tab-l').allInnerTexts(), ['Needs you', 'Working', 'Waiting', 'Done', 'Upcoming']);
  assert.equal(await page.locator('[data-tab=needs_you]').getAttribute('aria-selected'), 'true');
  assert.match(await page.locator('[data-panel=needs_you] .card-what').innerText(), /Line 0 of what a yes will do/);
  // On one workspace the list stays through a live refresh.
  await page.goto(`${base}/?tags=harbour-coffee&tab=waiting`);
  ctx.db.prepare("UPDATE tasks SET title = 'Get a fourth quote' WHERE ref = ?").run(b);
  // Said again until the page is listening.
  await until(async () => ctx.tasks.hub.emit('any', {}) && (await page.locator('[data-panel=waiting]').innerText()).includes('Get a fourth quote'), 'the refreshed list');
  assert.equal(await page.locator('[data-tab=waiting]').getAttribute('aria-selected'), 'true');
  await page.goto(`${base}/t/${a}`);
  // Folded, the card is a bar to tap; on a first visit it may already be open.
  if (await page.locator('.drawer-bar').isVisible()) await page.locator('.drawer-bar').tap();
  const answer = page.locator('.task-top .decide-box > .answer');
  await until(async () => {
    const box = await answer.boundingBox();
    return box && box.y > 0 && box.y + box.height <= 915;
  }, 'the answer on screen, the card unscrolled');
  // The soft edge over the answer means there is more to read. A card that fits has none over its last line.
  const edge = () => answer.evaluate((el) => getComputedStyle(el, '::before').display);
  await until(async () => (await edge()) === 'block' && page.locator('[data-read-more]').isVisible(), 'the soft edge and More to read');
  ctx.db.prepare("UPDATE tasks SET context = 'One short line.' WHERE ref = ?").run(a);
  await page.reload();
  if (await page.locator('.drawer-bar').isVisible()) await page.locator('.drawer-bar').tap();
  await until(async () => (await answer.isVisible()) && (await edge()) === 'none', 'no soft edge on a short card');
  assert.deepEqual(errors, []);
});

test('a card says what a yes does: who an email goes to, its subject and how it starts', () => {
  const html = whatLines({ action: 'Send the email', context: 'Ready to go.\n\nTo: sam@example.com\nSubject: Your quote\n\n```Email\nHi Sam,\n\nPlease go ahead.\n```' });
  assert.match(html, /To sam@example\.com/);
  assert.match(html, /Your quote/);
  assert.match(html, /Hi Sam, Please go ahead\./);
  assert.equal(whatLines({ action: 'Send it', context: '' }), '');
  // An email laid out line by line: who and what once, then how it starts.
  const plain = whatLines({ action: 'Send the email', context: 'From: us@example.com\nTo: sam@example.com\nCc: none\nSubject: Your quote\nAttachments: none\n\nHi Sam,\n\nPlease go ahead.' });
  assert.match(plain, /<span>Hi Sam, Please go ahead\.<\/span>/);
});

test('on a phone the answers stand clear of the text above them, and nothing shows above the heading as a card scrolls', { timeout: 120000 }, async (t) => {
  const { ctx, page, errors, base } = await start(t, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const ref = ctx.db.prepare('SELECT ref FROM tasks ORDER BY id LIMIT 1').get().ref;
  // An earlier question, ended, gives the task a conversation under the card.
  ctx.tasks.update(ref, { status: 'needs_you', needs: 'An earlier question', context: 'Asked before.' });
  ctx.tasks.update(ref, { status: 'working' });
  const open = async (context) => {
    ctx.db.prepare("UPDATE tasks SET status = 'needs_you', needs = 'Send it?', action = 'Send the quote', context = ? WHERE ref = ?").run(context, ref);
    await page.goto(`${base}/t/${ref}`);
    await page.locator('.task-top .decide-box > .answer').waitFor({ state: 'attached' });
    if (await page.locator('.drawer-bar').isVisible()) await page.locator('.drawer-bar').tap();
    await until(() => page.locator('[data-task-root].drawer-open').isVisible(), 'the card open');
  };
  await open('One short line.');
  const look = () => page.evaluate(() => {
    const ans = document.querySelector('.task-top .decide-box > .answer');
    return { gap: ans.getBoundingClientRect().top - ans.previousElementSibling.getBoundingClientRect().bottom, line: getComputedStyle(ans).boxShadow };
  });
  await until(async () => (await look()).line === 'none' && (await look()).gap >= 6, 'room and no line above the answers');
  await open(Array.from({ length: 40 }, (_, i) => `Line ${i}, in enough words to wrap on a phone screen.`).join('\n\n'));
  // The strip above the heading looks the same wherever the card is scrolled to.
  const strip = async (y) => {
    await page.evaluate((to) => { document.querySelector('.task-top').scrollTop = to; }, y);
    await page.waitForTimeout(300);
    const box = await page.locator('.task-top').boundingBox();
    return (await page.screenshot({ clip: { x: 0, y: box.y, width: 390, height: 5 } })).toString('base64');
  };
  const still = await strip(0);
  for (const y of [400, 411, 700]) assert.equal(await strip(y), still, `nothing shows above the heading at ${y}`);
  assert.deepEqual(errors, []);
});

test('Not finished on a project ready for review opens it again; Approve finishes it', { timeout: 120000 }, async (t) => {
  const { ctx, page, errors, base } = await start(t, { viewport: { width: 1440, height: 800 } });
  const status = () => ctx.db.prepare("SELECT status FROM projects WHERE slug = 'zebra-crossing'").get().status;
  for (const [button, becomes] of [['Not finished', 'open'], ['Approve', 'finished']]) {
    projectSet(ctx.db, { name: 'zebra-crossing', status: 'review', result: 'The lines are painted.' });
    await page.goto(`${base}/projects/zebra-crossing`);
    await page.getByRole('button', { name: button, exact: true }).click();
    await until(async () => status() !== 'review', `${button} to reach the server`);
    assert.equal(status(), becomes);
    await until(async () => (await at(page)) === '/projects/zebra-crossing' && !(await page.locator('.review-card').isVisible()), 'the card to go');
  }
  assert.deepEqual(errors, []);
});
