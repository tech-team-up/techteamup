/* global document, getComputedStyle */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { pageReady, pageSettled, quiet, setup, until } from './helpers.js';

// Several changes one after another: each has its own line, naming its task, and its Undo takes back that
// one and no other (public/manage.js say).
const TITLES = ['Order ten saddles', 'Book the village hall for the spring open day and the evening talk that follows it', 'Renew the van insurance'];

async function start(t, opts = {}) {
  const { db, tasks, adapter } = setup();
  const refs = [];
  for (const title of TITLES) {
    const { ref } = await tasks.create({ brand: 'Harbour Coffee', title, brief: 'b', start: false });
    tasks.update(ref, { status: 'review', summary: 's', result: 'All finished.', purpose: 'Asked for, and now there.', next_step: 'nothing' });
    refs.push(ref);
  }
  const app = createApp({ db, tasks, adapter, log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', timeout: 30_000 });
  t.after(() => browser.close());
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block', ...opts })).newPage();
  // How long each Undo stands is the server's to say: long here, so a slow machine doesn't end one mid-test.
  const stands = [];
  await page.route('**/approve', async (route) => {
    const r = await route.fetch();
    const d = await r.json();
    if (d.said) d.said.ms = stands.shift() || 90_000;
    await route.fulfill({ response: r, json: d });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  await page.goto(`${base}/?tab=needs_you`);
  await pageSettled(page);
  const status = (i) => getTask(db, refs[i]).status;
  const line = (i) => page.locator('.mi-toast', { hasText: TITLES[i] });
  const undo = (i) => line(i).getByRole('button', { name: 'Undo' });
  const approve = async (i) => {
    // A press while its card is still moving up is not taken (the tap guard), as for a person: press again.
    await until(async () => {
      if (status(i) === 'review') await page.locator(`form.approve[action="/t/${refs[i]}/approve"] button`).first().click({ timeout: 2000 }).catch(() => {});
      return undo(i).waitFor({ timeout: 1000 }).then(() => true, () => false);
    }, 20_000);
  };
  // Long enough on screen for a press to count, and where it is drawn.
  const still = async (i) => {
    await page.waitForTimeout(700);
    return undo(i).boundingBox();
  };
  return { db, tasks, page, base, refs, status, line, undo, approve, still, stands };
}

test('approving several tasks: each has its own line, and Undo takes back its own task only', { timeout: 120_000 }, async (t) => {
  const x = await start(t);
  await x.approve(0);
  assert.match(await x.line(0).innerText(), /^Approved\s+Order ten saddles\s+Undo$/);
  const first = await x.still(0);
  await x.approve(1);
  await x.approve(2);
  assert.equal(await x.page.locator('.mi-toast').count(), 3);
  // The first one's Undo has not moved, so a press on its way to it lands on it.
  const now = await x.undo(0).boundingBox();
  assert.deepEqual([now.x, now.y], [first.x, first.y]);
  await x.page.mouse.click(first.x + first.width / 2, first.y + first.height / 2);
  await until(() => x.status(0) === 'review');
  assert.deepEqual([1, 2].map(x.status), ['done', 'done']);
  await x.line(0).getByText('Undone').waitFor();
  // The one in the middle of the three, then the last: still there, still their own.
  await x.still(1);
  await x.undo(1).click();
  await until(() => x.status(1) === 'review');
  assert.equal(x.status(2), 'done');
  await x.undo(2).click();
  await until(() => x.status(2) === 'review');
  // A long name is cut to one line with dots and is whole for whoever asks.
  assert.equal(await x.line(1).locator('b').getAttribute('title'), TITLES[1]);
});

test('a press where another Undo was a moment ago does nothing', { timeout: 120_000 }, async (t) => {
  const x = await start(t);
  x.stands.push(12_000);
  await x.approve(0);
  await x.approve(1);
  const at = await x.still(0);
  const [px, py] = [at.x + at.width / 2, at.y + at.height / 2];
  await x.page.mouse.move(px, py);
  // Pressed in the same moment as the lower line's time runs out and the other comes down into its place:
  // the finger was on its way to the one that went.
  await x.page.evaluate(([cx, cy]) => {
    const lower = [...document.querySelectorAll('.mi-toast')].at(-1);
    globalThis.landed = new Promise((done) => {
      new globalThis.MutationObserver(() => {
        if (lower.isConnected) return;
        setTimeout(() => {
          const b = document.elementFromPoint(cx, cy)?.closest('.mi-toast button');
          b?.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true, detail: 1, clientX: cx, clientY: cy }));
          done(!!b);
        }, 50);
      }).observe(document.body, { childList: true, subtree: true });
    });
  }, [px, py]);
  assert.equal(await x.page.evaluate(() => globalThis.landed), true);
  await x.page.waitForTimeout(700);
  assert.deepEqual([0, 1].map(x.status), ['done', 'done']);
  // Pressed again now it has settled there, it is this task's.
  await x.page.mouse.click(px, py);
  await until(() => x.status(1) === 'review');
  assert.equal(x.status(0), 'done');
});

test('on a phone the lines fit, stay for the next page, and Undo can be pressed again after no answer', { timeout: 120_000 }, async (t) => {
  const x = await start(t, { viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true });
  // The Feedback tab, where an install has it, keeps to the same edge: out of the way while a line shows.
  await x.page.evaluate(() => document.body.append(Object.assign(document.createElement('button'), { className: 'fbt-tab', textContent: 'Feedback' })));
  assert.equal(await x.page.locator('.fbt-tab').isVisible(), true);
  await x.approve(0);
  await x.approve(1);
  assert.equal(await x.page.locator('.fbt-tab').isVisible(), false);
  const box = await x.line(1).boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 360, JSON.stringify(box));
  assert.ok((await x.undo(1).boundingBox()).height >= 40);
  const name = await x.line(1).locator('b').evaluate((b) => ({ cut: b.scrollWidth > b.clientWidth, dots: getComputedStyle(b).textOverflow, high: b.offsetHeight }));
  assert.ok(name.cut && name.dots === 'ellipsis' && name.high < 30, JSON.stringify(name));
  // The next task opens as a page of its own: both can still be taken back.
  await x.page.goto(`${x.base}/t/${x.refs[2]}`);
  await pageReady(x.page);
  assert.equal(await x.page.locator('.mi-toast').count(), 2);
  await x.page.route('**/manage/undo', (r) => r.abort(), { times: 1 });
  await x.still(0);
  await x.undo(0).tap();
  await x.line(0).getByText(/no connection/).waitFor();
  assert.equal(x.status(0), 'done');
  await x.still(0);
  await x.undo(0).tap();
  await until(() => x.status(0) === 'review');
  assert.equal(x.status(1), 'done');
});

test('Undo on a task that has moved on is refused by name, and the others keep theirs', { timeout: 120_000 }, async (t) => {
  const x = await start(t);
  await x.approve(0);
  await x.approve(1);
  await x.tasks.message(x.refs[0], 'One more thing');
  await x.still(0);
  await x.undo(0).click();
  await x.line(0).getByText(/moved on since/).waitFor();
  assert.equal(await x.undo(0).count(), 0);
  assert.equal(await x.undo(1).count(), 1);
  assert.notEqual(x.status(0), 'review');
});

test('pressing a line anywhere but Undo opens its task, and a double tap on Undo does not', { timeout: 120_000 }, async (t) => {
  // On a phone: a page of its own.
  const x = await start(t, { viewport: { width: 448, height: 900 }, isMobile: true, hasTouch: true });
  await x.approve(0);
  await x.still(0);
  const at = await x.undo(0).boundingBox();
  const [px, py] = [at.x + at.width / 2, at.y + at.height / 2];
  await x.page.touchscreen.tap(px, py);
  await x.line(0).getByText('Undone').waitFor();
  await x.page.touchscreen.tap(px, py);
  await until(() => x.status(0) === 'review');
  await x.page.waitForTimeout(700);
  assert.equal(new URL(x.page.url()).pathname, '/');
  await x.approve(1);
  await x.still(1);
  // The very edge of the line, off the words.
  const box = await x.line(1).boundingBox();
  await x.page.touchscreen.tap(box.x + 5, box.y + box.height - 5);
  await x.page.waitForURL(`**/t/${x.refs[1]}`);
  await pageReady(x.page);
  assert.equal(x.status(1), 'done');
  assert.equal(await x.undo(1).count(), 1); // still on offer there
});

test('on a computer the line opens its task beside the list, by keyboard too, and a deleted task opens nothing', { timeout: 120_000 }, async (t) => {
  const x = await start(t);
  await x.approve(0);
  await x.approve(1);
  await x.still(0);
  await x.page.evaluate(() => (globalThis.samePage = true));
  await x.line(0).locator('b').click();
  await x.page.waitForURL(`**/t/${x.refs[0]}`);
  await x.line(1).getByRole('link').focus();
  await x.page.keyboard.press('Enter');
  await x.page.waitForURL(`**/t/${x.refs[1]}`);
  assert.equal(await x.page.evaluate(() => globalThis.samePage), true);
  // Light on a light page, dark on a dark one.
  const shade = () => x.page.evaluate(() => {
    const c = document.createElement('canvas').getContext('2d');
    c.fillStyle = getComputedStyle(document.querySelector('.mi-toasts')).backgroundColor;
    c.fillRect(0, 0, 1, 1);
    return c.getImageData(0, 0, 1, 1).data[0];
  });
  await x.page.evaluate(() => (document.documentElement.dataset.theme = 'light'));
  assert.ok((await shade()) > 240);
  await x.page.evaluate(() => (document.documentElement.dataset.theme = 'dark'));
  assert.ok((await shade()) < 60);
  const gone = await x.page.evaluate((m) => fetch('/manage', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ m, do: 'delete' }) }).then((r) => r.json()), `task:${x.refs[2]}`);
  assert.deepEqual([gone.name, gone.ref], [TITLES[2], '']);
  const back = await x.page.evaluate((id) => fetch('/manage/undo', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) }).then((r) => r.json()), gone.undo);
  assert.equal(back.ref, x.refs[2]);
});

test('a line swiped to either side goes, its change stands, and a short or upward drag leaves it', { timeout: 120_000 }, async (t) => {
  const x = await start(t, { viewport: { width: 448, height: 900 }, isMobile: true, hasTouch: true });
  const cdp = await x.page.context().newCDPSession(x.page);
  const touch = (type, px, py) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: px, y: py }] });
  // From a place on the line, by dx and dy, held at the end so only the distance counts.
  const swipe = async (at, dx, dy = 0) => {
    const [px, py] = [at.x + at.width / 2, at.y + at.height / 2];
    await touch('touchStart', px, py);
    for (let i = 1; i <= 8; i++) await touch('touchMove', px + (dx * i) / 8, py + (dy * i) / 8);
    await x.page.waitForTimeout(400);
    await touch('touchEnd');
    await x.page.waitForTimeout(400);
  };
  await x.approve(0);
  await x.approve(1);
  await x.still(0);
  const home = await x.line(0).boundingBox();
  await swipe(home, 45);
  await swipe(home, 0, -60);
  assert.deepEqual(await x.line(0).boundingBox(), home); // back where it was
  // Started on Undo itself: a swipe, not a press.
  await swipe(await x.undo(1).boundingBox(), -150);
  assert.equal(await x.line(1).count(), 0);
  assert.equal(await x.line(0).count(), 1);
  await swipe(await x.line(0).boundingBox(), 150);
  assert.equal(await x.page.locator('.mi-toasts').count(), 0);
  assert.equal(new URL(x.page.url()).pathname, '/');
  await x.page.reload();
  await pageReady(x.page);
  assert.equal(await x.page.locator('.mi-toasts').count(), 0); // gone for good
  assert.deepEqual([x.status(0), x.status(1)], ['done', 'done']);
  // The next one is drawn in its place, and still opens its task.
  await x.approve(2);
  await x.still(2);
  await x.line(2).locator('b').tap();
  await x.page.waitForURL(`**/t/${x.refs[2]}`);
});

test('a mouse can drag a line away without opening its task', { timeout: 120_000 }, async (t) => {
  const x = await start(t);
  await x.approve(0);
  await x.still(0);
  const at = await x.line(0).locator('b').boundingBox();
  await x.page.mouse.move(at.x + 20, at.y + 8);
  await x.page.mouse.down();
  await x.page.mouse.move(at.x + 170, at.y + 10, { steps: 8 });
  await x.page.mouse.up();
  await until(async () => (await x.page.locator('.mi-toasts').count()) === 0);
  assert.equal(new URL(x.page.url()).pathname, '/');
  assert.equal(x.status(0), 'done');
});

test('on a computer the lines lie over the list of tasks, not over the task or chat beside it', { timeout: 120_000 }, async (t) => {
  const x = await start(t);
  const box = (sel) => x.page.locator(sel).first().boundingBox();
  const overList = async () => {
    const [l, list, ask] = [await box('.mi-toasts'), await box('.col-list'), await box('form.ask')];
    assert.ok(l.x >= list.x && l.x + l.width <= list.x + list.width, JSON.stringify([l, list]));
    assert.ok(l.y + l.height <= ask.y, JSON.stringify([l, ask]));
  };
  await x.approve(0);
  await x.still(0);
  await overList();
  // With a task open beside it, approved there or in the list.
  await x.line(0).locator('b').click();
  await x.page.waitForURL(`**/t/${x.refs[0]}`);
  await x.page.locator('form.composer').waitFor();
  await x.approve(1);
  await x.still(1);
  await overList();
  // The list dragged narrower takes them with it.
  await x.page.evaluate(() => (document.querySelector('.col-list').style.maxWidth = '300px'));
  await until(async () => (await box('.mi-toasts')).width <= 276);
  await overList();
  // A page with neither: the middle of the page, not of the window with its menu.
  await x.page.goto(`${x.base}/overview`);
  const [l, wide] = [await box('.mi-toasts'), await box('.col-wide')];
  assert.ok(Math.abs(l.x + l.width / 2 - (wide.x + wide.width / 2)) <= 1, JSON.stringify([l, wide]));
});

// Every button and message drawn where the lines are, the lines themselves apart: there must be none.
const under = (page) => page.evaluate(() => {
  const r = document.querySelector('.mi-toasts').getBoundingClientRect();
  const found = new Set();
  for (let px = r.left + 4; px < r.right; px += 16) for (let py = r.top + 3; py < r.bottom; py += 8) {
    const e = document.elementsFromPoint(px, py).find((n) => !n.closest('.mi-toasts'))?.closest('.card, .t-owner, .t-assistant, .decide-box, .qrun, button, a, textarea');
    if (e) found.add(`${e.tagName}.${e.className}`);
  }
  return [...found];
});
for (const [where, opts] of [['a computer', { viewport: { width: 1280, height: 800 } }], ['a phone', { viewport: { width: 412, height: 800 }, isMobile: true, hasTouch: true }]]) {
  test(`on ${where} the lines never lie on a card: at the end of the list its last buttons stay above them`, { timeout: 120_000 }, async (t) => {
    const x = await start(t, opts);
    const end = () => x.page.evaluate(() => [document.scrollingElement, document.querySelector('.col-list')].forEach((e) => (e.scrollTop = e.scrollHeight)));
    const last = () => x.page.locator('form.approve button:visible').last().boundingBox();
    const top = async () => (await x.page.locator('.mi-toasts').boundingBox()).y;
    await x.page.setViewportSize({ width: opts.viewport.width, height: 460 }); // short, so the list scrolls
    await end();
    await x.approve(0);
    // The list was at its end and still is, with nobody scrolling it.
    await until(async () => (await last()).y + (await last()).height <= (await top()));
    assert.deepEqual(await under(x.page), []);
    await x.approve(1);
    await until(async () => (await last()).y + (await last()).height <= (await top()));
    assert.deepEqual(await under(x.page), []);
    // Halfway up, a card is cut off above them, as it is above the Ask box.
    await x.page.evaluate(() => [document.scrollingElement, document.querySelector('.col-list')].forEach((e) => (e.scrollTop = Math.round(e.scrollHeight / 4))));
    assert.deepEqual(await under(x.page), []);
    // Gone, and so is the room.
    for (const i of [0, 1]) {
      await x.still(i);
      await x.undo(i).click();
    }
    await x.page.locator('.mi-toasts').waitFor({ state: 'detached', timeout: 20_000 });
    assert.deepEqual(await x.page.evaluate(() => [document.documentElement.dataset.lines ?? '', document.documentElement.style.getPropertyValue('--lines-h'), getComputedStyle(document.querySelector('.ask')).marginTop]), ['', '', '0px']);
  });
}

test('on a task on a phone the lines have their own room, and the message box stays on the screen with the keyboard up', { timeout: 120_000 }, async (t) => {
  const x = await start(t, { viewport: { width: 412, height: 860 }, isMobile: true, hasTouch: true });
  await x.approve(0);
  await x.approve(1);
  await x.page.goto(`${x.base}/t/${x.refs[2]}`);
  await pageReady(x.page);
  for (const height of [860, 420]) {
    await x.page.setViewportSize({ width: 412, height });
    await x.page.waitForTimeout(400);
    assert.deepEqual(await under(x.page), [], `at ${height}`);
    const box = await x.page.locator('form.composer').boundingBox();
    assert.ok(box.y >= 0 && box.y + box.height <= height, `at ${height}: ${JSON.stringify(box)}`);
  }
});

test('on a page with no message box the lines stand on a clear strip, and the page can be scrolled past them', { timeout: 120_000 }, async (t) => {
  const x = await start(t, { viewport: { width: 412, height: 700 }, isMobile: true, hasTouch: true });
  await x.approve(0);
  await x.page.goto(`${x.base}/settings`);
  await x.page.locator('.mi-toasts').waitFor();
  await x.page.evaluate(() => (document.scrollingElement.scrollTop = 1e6));
  await x.page.waitForTimeout(300);
  assert.deepEqual(await under(x.page), []);
  assert.equal(await x.page.evaluate(() => getComputedStyle(document.body, '::after').position), 'fixed');
});
