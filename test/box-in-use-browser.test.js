/* global document, innerHeight */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { getTask } from '../src/db.js';
import { createErrorLog } from '../src/errors.js';
import { createApp } from '../src/server.js';
import { pageSettled, quiet, setup } from './helpers.js';

// A live update never takes the box someone is typing in: not its focus (which closes a phone's
// keyboard), not its words. On a phone the message box lost both mid-word when a set of questions
// arrived, because the stylesheet put the box away while questions are open; a code's box did when its time
// ran out, because it was switched off. Neither shows as a script calling blur() or the box being removed.
// Real app and stylesheet: someone types, the update arrives over the live stream, and they carry on.

const CHROME = '/usr/bin/google-chrome';
const skip = !fs.existsSync(CHROME) && 'no Chrome';
const LIVE = 'https://www.browserbase.com/devtools-fullscreen/inspector.html?wss=connect.euc1.browserbase.com/debug/s1/devtools/page/P1?t=tok&debug=true';
const PHONE = { viewport: { width: 448, height: 520 }, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (Linux; Android 15; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36' };
const DESK = { viewport: { width: 1440, height: 900 } };
const WIDE = { viewport: { width: 2200, height: 1100 } };
const QUESTIONS = { status: 'needs_you', needs: '2 decisions on the range', questions: [{ question: 'Which size first?', context: 'Small sells more.', options: ['Small', 'Large'] }, { question: 'Which colour?', options: ['Red', 'Blue'] }] };

async function start(t) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, errors: createErrorLog({ db: ctx.db, build: 'test1' }), mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  t.after(() => browser.close());
  const errors = [];
  const reports = [];
  const open = async (path, device) => {
    const page = await (await browser.newContext({ ...device, serviceWorkers: 'block' })).newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.route('https://www.browserbase.com/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<p>live view</p>' }));
    await page.route('**/api/errors', (r) => {
      reports.push(...JSON.parse(r.request().postData() || '[]'));
      return r.fulfill({ status: 204 });
    });
    await page.goto(`http://127.0.0.1:${server.address().port}${path}`, { waitUntil: 'load' });
    await pageSettled(page);
    return page;
  };
  const base = `http://127.0.0.1:${server.address().port}`;
  const raise = (body) => fetch(`${base}/api/urgent`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer secret' }, body: JSON.stringify({ wait_s: 0, ...body }) }).then((r) => r.json());
  const make = (title, more = { request: 'Please sort this out.' }) => ctx.tasks.create({ brand: 'SC', title, brief: 'b', start: false, ...more });
  return { ...ctx, raise, open, make, errors, reports };
}
// What holds the cursor, its words, and whether it can really be seen and typed in.
const held = (page) =>
  page.evaluate(() => {
    const a = document.activeElement;
    if (!a || !a.matches('input, textarea')) return { in: a?.tagName || '' };
    const b = a.getBoundingClientRect();
    const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
    return { in: a.closest('.composer') ? 'message' : a.closest('.qreply') ? 'answer' : a.closest('.u-answer') ? 'code' : a.name, words: a.value, seen: b.height > 0 && b.bottom <= innerHeight + 1 && b.top >= 0 && hit === a };
  });

for (const [name, device] of [['phone', PHONE], ['computer', DESK], ['wide screen', WIDE]]) {
  for (const solo of [false, true]) test(`questions arriving while a message is being typed leave its box alone (${name}${solo ? ', nothing said yet' : ''})`, { timeout: 120000, skip }, async (t) => {
    const { tasks, open, make, errors } = await start(t);
    const tk = await make('Plan the range', solo ? {} : undefined);
    // Nothing said yet: the card has the page, with the message box under it.
    if (solo) tasks.update(tk.ref, { status: 'needs_you', needs: 'Approve the plan', context: 'One page.', action: 'Go ahead' });
    const page = await open(`/t/${tk.ref}`, device);
    await page.click('.composer textarea');
    await page.keyboard.type('we have had two listi');
    tasks.update(tk.ref, QUESTIONS);
    await page.waitForSelector('.task-top .qreply', { state: 'attached' });
    await page.waitForTimeout(400);
    await page.keyboard.type('ngs');
    assert.deepEqual(await held(page), { in: 'message', words: 'we have had two listings', seen: true });
    // Another update while still writing changes nothing either.
    tasks.update(tk.ref, { summary: 'Still here.' });
    await page.waitForTimeout(700);
    await page.keyboard.type('!');
    assert.deepEqual(await held(page), { in: 'message', words: 'we have had two listings!', seen: true });
    assert.deepEqual(errors, []);
  });
}

test('a message begun before the questions came is sent as a message, never as an answer, and the questions then have the page', { timeout: 120000, skip }, async (t) => {
  const { db, tasks, adapter, open, make, errors } = await start(t);
  for (const device of [PHONE, DESK]) {
    const tk = await make('Plan the range');
    const page = await open(`/t/${tk.ref}`, device);
    await page.click('.composer textarea');
    await page.keyboard.type('also check the shop');
    tasks.update(tk.ref, QUESTIONS);
    await page.waitForSelector('.task-top .qreply', { state: 'attached' });
    await page.waitForTimeout(400);
    await page.click('.composer .send');
    await page.waitForFunction(() => !document.querySelector('.task').classList.contains('writing'));
    await page.waitForTimeout(600);
    assert.equal(getTask(db, tk.ref).status, 'needs_you');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM questions WHERE answer IS NOT NULL').get().n, 0, 'no question was answered by it');
    assert.ok(adapter.runs.some((r) => r.input === '[Relayed from the message box (the card stays open)] also check the shop'), 'the words reached the task as a message');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM message_receipts WHERE id LIKE 'web-%' AND task_id = (SELECT id FROM tasks WHERE ref = ?)").get(tk.ref).n, 1, 'the same send again would be the same message');
    if (device === DESK) assert.equal(await page.isVisible('.composer'), false, 'sent: the box is put away until the questions are done');
  }
  assert.deepEqual(errors, []);
});

test('a message box left empty while questions are open is put away as before', { timeout: 120000, skip }, async (t) => {
  const { tasks, open, make } = await start(t);
  const tk = await make('Plan the range');
  const page = await open(`/t/${tk.ref}`, DESK);
  await page.click('.composer textarea');
  tasks.update(tk.ref, QUESTIONS);
  await page.waitForSelector('.task-top .qreply', { state: 'attached' });
  await page.waitForTimeout(400);
  assert.deepEqual(await held(page), { in: 'message', words: '', seen: true });
  await page.click('.qreply textarea');
  await page.waitForTimeout(300);
  assert.equal(await page.isVisible('.composer'), false);
  assert.equal((await held(page)).in, 'answer', 'the answer box kept the cursor it was given');
});

for (const [name, device] of [['phone', PHONE], ['computer', DESK]]) test(`questions taken back while an answer is being typed: its words and the cursor go to the message box (${name})`, { timeout: 120000, skip }, async (t) => {
  const { tasks, open, make, errors } = await start(t);
  const tk = await make('Plan the range');
  tasks.update(tk.ref, QUESTIONS);
  const page = await open(`/t/${tk.ref}`, device);
  await page.click('.qreply textarea');
  await page.keyboard.type('the small one, but only');
  tasks.update(tk.ref, { status: 'working', summary: 'Found the answer.' });
  await page.waitForSelector('.task-top .qreply', { state: 'detached' });
  await page.waitForTimeout(400);
  await page.keyboard.type(' in red');
  assert.deepEqual(await held(page), { in: 'message', words: 'the small one, but only in red', seen: true });
  assert.deepEqual(errors, []);
});

for (const [name, path] of [['on the list', () => '/'], ['docked over a task', (ref) => `/t/${ref}`]]) test(`a code request that ends while the code is being typed keeps its box until it is left (${name})`, { timeout: 120000, skip }, async (t) => {
  const { db, raise, open, make, errors, reports } = await start(t);
  const tk = await make('Download the statements');
  for (const how of ['time runs out', 'dealt with elsewhere']) {
    const ask = await raise({ ref: tk.ref, kind: 'code', question: 'Code just texted to you', expires_in_minutes: 3, from: 'Max' });
    const page = await open(path(tk.ref), PHONE);
    const box = page.locator(`.ucard[data-urgent="${ask.id}"] input`).locator('visible=true');
    await box.click();
    await page.keyboard.type('48');
    if (how === 'time runs out') {
      db.prepare('UPDATE urgent_asks SET expires_at = ? WHERE id = ?').run(Date.now() - 1, ask.id);
      await page.evaluate((id) => document.querySelectorAll(`.ucard[data-urgent="${id}"]`).forEach((c) => (c.dataset.expires = String(Date.now()))), ask.id);
    } else {
      await fetch(`${page.url().split('/').slice(0, 3).join('/')}/api/urgent/${ask.id}/cancel`, { method: 'POST', headers: { Authorization: 'Bearer secret' } });
    }
    await page.waitForSelector(`.ucard.gone[data-urgent="${ask.id}"]`, { timeout: 20000 });
    await page.waitForTimeout(3000); // past the refresh that takes an ended request off
    await page.keyboard.type('15');
    assert.deepEqual(await held(page), { in: 'code', words: '4815', seen: true }, how);
    const said = await page.locator(`.ucard[data-urgent="${ask.id}"] .u-err`).locator('visible=true').innerText();
    assert.match(said, how === 'time runs out' ? /^Time ran out before this was sent/ : /^This isn't needed any more/);
    // Left: it goes.
    await page.evaluate(() => document.activeElement.blur());
    await page.waitForFunction((id) => ![...document.querySelectorAll(`.ucard[data-urgent="${id}"]`)].some((c) => c.offsetParent), ask.id);
    await page.close();
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(reports.filter((r) => r.kind === 'keyboard' && !/blur\(\) called/.test(JSON.stringify(r))), []);
});

test('typing into the live browser box carries on when the task changes status', { timeout: 120000, skip }, async (t) => {
  const { tasks, open, make, reports } = await start(t);
  const tk = await make('Pay the licence fee');
  tasks.update(tk.ref, { status: 'needs_you', needs: 'Paste the details, then tap Done.', options: ['Done', "Can't do it"], browser: LIVE });
  const page = await open(`/t/${tk.ref}`, PHONE);
  if (await page.evaluate(() => document.querySelector('.task').classList.contains('drawer-open'))) await page.tap('.drawer-foot > .drawer-close');
  await page.tap('.lb-type input');
  await page.keyboard.type('4111 ');
  tasks.update(tk.ref, { status: 'working', summary: 'Carrying on.' });
  await page.waitForFunction(() => !document.querySelector('.task-top .answer'));
  await page.waitForTimeout(400);
  await page.keyboard.type('1111');
  assert.deepEqual({ ...(await held(page)), seen: undefined }, { in: 'lbt', words: '4111 1111', seen: undefined });
  // A tap in the live picture takes the focus into its frame: the owner's own, not a fault to report.
  await page.locator('.live-browser iframe').tap();
  await page.waitForFunction(() => document.activeElement?.tagName === 'IFRAME');
  await page.waitForTimeout(1500);
  assert.deepEqual(reports.filter((r) => r.kind === 'keyboard'), []);
});

test('a title being changed in place is not saved half typed by a live update', { timeout: 120000, skip }, async (t) => {
  const { db, tasks, open, make, errors } = await start(t);
  const tk = await make('Plan the range');
  const page = await open(`/t/${tk.ref}`, DESK);
  await page.click('h1[data-title]');
  await page.keyboard.type('Plan the wint');
  tasks.update(tk.ref, { summary: 'Half way.' });
  await page.waitForFunction(() => document.querySelector('.task-top').textContent.includes('Half way.'));
  await page.waitForTimeout(300);
  await page.keyboard.type('er range');
  assert.equal((await held(page)).words, 'Plan the winter range');
  assert.equal(getTask(db, tk.ref).title, 'Plan the range', 'nothing saved until it is finished');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('.title-row h1')?.textContent === 'Plan the winter range' && !document.querySelector('.mi-in'));
  assert.equal(getTask(db, tk.ref).title, 'Plan the winter range');
  assert.deepEqual(errors, []);
});

test('parts coming, going and moving beside a box in use never build it again', { timeout: 120000, skip }, async (t) => {
  const { open } = await start(t);
  const page = await open('/', PHONE);
  const out = await page.evaluate(async () => {
    const src = document.querySelector('script[type="module"][src*="/app.js"]').src;
    const { morph } = await import(new URL('morph.js', src).href);
    const box = '<div class="b"><form action="/x"><input name="v"></form></div>';
    const from = `<div>one</div>${box}<div>two</div><div id="k">three</div>`;
    const el = document.createElement('section');
    document.body.prepend(el);
    const res = {};
    for (const [name, to] of Object.entries({
      'the part before it goes': `${box}<div>two</div><div id="k">three</div>`,
      'a part comes before it': `<div>new</div><div>one</div>${box}<div id="k">three</div>`,
      'a named part moves above it': `<div id="k">three</div>${box}`,
    })) {
      el.replaceChildren();
      el.innerHTML = from;
      const f = el.querySelector('input');
      f.focus();
      f.value = 'half a wo';
      let lost = 0;
      f.addEventListener('blur', () => lost++);
      morph(el, to);
      const want = document.createElement('template');
      want.innerHTML = to;
      res[name] = { kept: el.querySelector('input') === f, focus: document.activeElement === f, words: el.querySelector('input').value, lost, right: [...el.children].map((c) => c.textContent).join() === [...want.content.children].map((c) => c.textContent).join() };
      f.blur();
    }
    el.remove();
    return res;
  });
  for (const [name, r] of Object.entries(out)) assert.deepEqual(r, { kept: true, focus: true, words: 'half a wo', lost: 0, right: true }, name);
});

test('the keyboard report says what put the box away, and that a script drove the browser', { timeout: 120000, skip }, async (t) => {
  const { open, make, reports } = await start(t);
  const tk = await make('Plan the range');
  for (const [how, want] of [['hide', /^form\.composer.* hidden$/], ['inert', /^form\.composer.* made inert$/], ['off', /^switched off$/]]) {
    const page = await open(`/t/${tk.ref}`, PHONE);
    await page.tap('.composer textarea');
    await page.keyboard.type('hello');
    await page.waitForTimeout(1200);
    const n = reports.length;
    await page.evaluate((h) => {
      const f = document.querySelector('.composer');
      if (h === 'hide') f.style.display = 'none';
      else if (h === 'inert') f.inert = true;
      else f.querySelector('textarea').disabled = true;
    }, how);
    for (let i = 0; i < 40 && reports.length === n; i++) await page.waitForTimeout(100);
    const detail = typeof reports[n]?.detail === 'string' ? JSON.parse(reports[n].detail) : reports[n]?.detail;
    assert.match(String(detail?.away), want, how);
    assert.equal(detail.automated, true);
    await page.close();
  }
});
