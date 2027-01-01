/* global document, window, getComputedStyle, innerHeight */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { pageSettled, quiet, setup, untilSettled } from './helpers.js';

// A page that moves just as the owner taps can land the finger on a different button ("Send Taylor
// the email"). On an Android phone (412 x 915, touch): a decision button that has just moved
// or changed under the finger takes no tap (card swapped mid-turn, content growing above it, an
// urgent card arriving on the inbox or over a task); a button still on an old screen is refused by
// the server; nothing covers the buttons once things have settled. Screenshots go to SHOTS_DIR.
const CHROME = '/usr/bin/google-chrome';
const PHONE = {
  viewport: { width: 412, height: 915 },
  deviceScaleFactor: 3.5,
  isMobile: true,
  hasTouch: true,
  userAgent: 'Mozilla/5.0 (Linux; Android 15; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36',
};
const shots = process.env.SHOTS_DIR;
const shot = (page, name) => (shots ? page.screenshot({ path: `${shots}/${name}.png` }) : null);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out');
    await wait(50);
  }
}
const CONTEXT = '```Email to Taylor\nFrom: Alex <alex@example.com>\nTo: contact@example.com\nSubject: Re: Proof\n\nHi Taylor,\n\nThe proof is ready.\n```';
const SWAPPED = { status: 'needs_you', needs: "Pick how to handle Chris's low-resolution images before anything goes to Taylor or her.", context: 'Nothing has been sent. Both proof pages fail one check.', options: ['Ask her for originals', 'Upscale backgrounds, v2', 'Print as supplied'] };

async function start(t) {
  const ctx = setup();
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const browser = await chromium.launch({ executablePath: CHROME });
  t.after(async () => {
    await browser.close();
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  // Everything that reached the assistant or is waiting to: runs started and the queue.
  const delivered = () => [...ctx.adapter.runs.map((r) => r.input), ...ctx.db.prepare('SELECT text FROM queued').all().map((q) => q.text)].join('\n');
  const raise = (body) => fetch(`${base}/api/urgent`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer secret' }, body: JSON.stringify({ wait_s: 0, from: 'Max', ...body }) }).then((r) => r.json());
  return { ctx, base, browser, delivered, raise };
}

async function actionCard(ctx, title = 'Proof for Taylor') {
  const tk = await ctx.tasks.create({ brand: 'SC', title, brief: 'b', start: false });
  ctx.tasks.update(tk.ref, { status: 'needs_you', needs: "Check the proof and OK the email telling Taylor it's done.", summary: 'Proof ready, all checks run.', context: CONTEXT, action: 'Send Taylor the email' });
  return tk.ref;
}

const centre = (page, sel) => page.locator(sel).filter({ visible: true }).first().evaluate((el) => {
  const b = el.getBoundingClientRect();
  return { x: b.left + b.width / 2, y: b.top + b.height / 2, top: b.top, bottom: b.bottom };
});

// A deliberate tap, as a person makes it: once the button has stayed put longer than the settle time.
async function steadyTap(page, sel) {
  await untilSettled(page, sel);
  const c = await centre(page, sel);
  await page.touchscreen.tap(c.x, c.y);
}

// Nothing covers a visible decision button or the line saying what is needed: its centre and all
// four corners (2px in) are the element itself. Only the page's permanent bars (header, message box,
// which a list scrolls under) may sit over them; an urgent card or a toast never.
const covered = (page) => page.evaluate(() => {
  const out = [];
  const bars = (n) => {
    for (; n && n !== document.body; n = n.parentElement) if (['fixed', 'sticky'].includes(getComputedStyle(n).position)) return n;
    return null;
  };
  for (const el of document.querySelectorAll('form.answer button, form.approve button, form.u-answer button, .decide-card .call, .card .needs')) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height || r.bottom <= 0 || r.top >= innerHeight) continue;
    // Scrolled out of view inside a scrolling area (the phone header scrolls when it is tall) is
    // not covered: nothing can be tapped there by mistake. Only the part on show is checked.
    let clip = { top: 0, bottom: innerHeight };
    for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) {
      if (!/(auto|scroll|hidden)/.test(getComputedStyle(n).overflowY)) continue;
      const c = n.getBoundingClientRect();
      clip = { top: Math.max(clip.top, c.top), bottom: Math.min(clip.bottom, c.bottom) };
    }
    const top = Math.max(r.top, clip.top);
    const bottom = Math.min(r.bottom, clip.bottom);
    if (bottom - top < 4) continue;
    const pts = [[r.left + r.width / 2, (top + bottom) / 2], [r.left + 2, top + 2], [r.right - 2, top + 2], [r.left + 2, bottom - 2], [r.right - 2, bottom - 2]];
    for (const [x, y] of pts) {
      const hit = document.elementFromPoint(x, y);
      if (!hit || el.contains(hit) || hit.contains(el)) continue;
      const bar = bars(hit);
      if (bar && !bar.matches('.urgent-dock, .ucard, .u-toast') && !bars(el)) continue;
      out.push(`"${el.textContent.trim().slice(0, 40)}" is under ${hit.className || hit.tagName}`);
      break;
    }
  }
  return out;
});

test('phone: the card swapped mid-turn, a tap at the old Send button takes nothing; the new answer goes once settled', { timeout: 120000 }, async (t) => {
  const s = await start(t);
  const ref = await actionCard(s.ctx);
  const page = await (await s.browser.newContext(PHONE)).newPage();
  await page.goto(`${s.base}/t/${ref}`);
  await untilSettled(page);
  const old = await centre(page, 'form.answer button[value="Go ahead: Send Taylor the email"]');
  await shot(page, 'swap-1-before');
  s.ctx.tasks.update(ref, SWAPPED);
  await page.locator('form.answer button[value="Ask her for originals"]').filter({ visible: true }).waitFor({ timeout: 5000 });
  // The finger lands where Send was, or on the new first answer that took its place.
  const landed = await centre(page, 'form.answer button[value="Ask her for originals"]');
  await page.touchscreen.tap(old.x, old.y);
  await page.touchscreen.tap(landed.x, landed.y);
  await shot(page, 'swap-2-tap-at-old-spot');
  await wait(1200);
  assert.doesNotMatch(s.delivered(), /Send Taylor|Ask her|Upscale|Print as/, 'the tap under the swap took nothing');
  assert.equal(getTask(s.ctx.db, ref).status, 'needs_you');
  await pageSettled(page); // nothing covers the buttons once things have settled (an arriving card's entrance has ended)
  assert.deepEqual(await covered(page), []);
  await steadyTap(page, 'form.answer button[value="Ask her for originals"]');
  await until(() => /Ask her for originals/.test(s.delivered()));
  assert.match(s.delivered(), /Ask her for originals/);
  assert.doesNotMatch(s.delivered(), /Send Taylor/);
});

test('phone: a Send button still on an old screen is refused by the server; nothing goes and the box stays empty', { timeout: 120000 }, async (t) => {
  const s = await start(t);
  const ref = await actionCard(s.ctx);
  const ctx = await s.browser.newContext(PHONE);
  const page = await ctx.newPage();
  // The live updates never arrive (a phone that had not caught up): the old card stays on screen.
  await page.route('**/events**', (r) => r.abort());
  await page.route(`**/t/${ref}/partial**`, (r) => r.abort());
  await page.goto(`${s.base}/t/${ref}`);
  await untilSettled(page);
  s.ctx.tasks.update(ref, SWAPPED);
  await wait(500);
  assert.equal(await page.locator('form.answer button[value="Go ahead: Send Taylor the email"]').filter({ visible: true }).count(), 1, 'the old card is still on this screen');
  // A deliberate tap on it, so it is the server that refuses it, not the tap guard.
  await steadyTap(page, 'form.answer button[value="Go ahead: Send Taylor the email"]');
  const bubble = page.locator('.decide-box .warn[role=alert]');
  await bubble.waitFor({ timeout: 5000 });
  assert.match(await bubble.textContent(), /changed before your tap arrived, so nothing was sent/);
  assert.equal(await page.inputValue('textarea[name="text"]'), '', 'the old answer is not put back in the box to send again');
  await wait(300);
  assert.doesNotMatch(s.delivered(), /Send Taylor/);
  assert.equal(getTask(s.ctx.db, ref).needs, SWAPPED.needs);
  await shot(page, 'stale-refused');
});

test('phone: content growing above the buttons moves them; a tap in that moment takes nothing, the next one goes', { timeout: 120000 }, async (t) => {
  const s = await start(t);
  const ref = await actionCard(s.ctx);
  const page = await (await s.browser.newContext(PHONE)).newPage();
  await page.goto(`${s.base}/t/${ref}`);
  await untilSettled(page);
  const sel = 'form.answer button[value="Go ahead: Send Taylor the email"]';
  const before = await centre(page, sel);
  // The assistant's turn rewrites the summary while the card is up: the card grows above the buttons.
  s.ctx.tasks.update(ref, { summary: 'Proof ready. Checked size, bleed, safe area, hidden base, CMYK, fonts outlined, QR codes, template removed and her images untouched. One check fails: image resolution over 100dpi on both pages, from her own photos.' });
  await page.waitForFunction(([q, y]) => {
    const b = [...document.querySelectorAll(q)].find((x) => x.offsetParent);
    return b && Math.abs(b.getBoundingClientRect().top + b.getBoundingClientRect().height / 2 - y) > 4;
  }, [sel, before.y], { timeout: 5000 });
  const moved = await centre(page, sel);
  // Both where the finger was aimed and where the button now is.
  await page.touchscreen.tap(before.x, before.y);
  await page.touchscreen.tap(moved.x, moved.y);
  await shot(page, 'grow-tap-while-moving');
  await wait(800);
  assert.doesNotMatch(s.delivered(), /Send Taylor|do it myself/, 'nothing taken while the button moved');
  await pageSettled(page); // nothing covers the buttons once things have settled (an arriving card's entrance has ended)
  assert.deepEqual(await covered(page), []);
  await steadyTap(page, sel);
  await until(() => /Go ahead: Send Taylor the email/.test(s.delivered()));
  await wait(400);
  assert.equal((s.delivered().match(/Go ahead: Send Taylor the email/g) || []).length, 1, 'a settled, deliberate tap goes, once');
});

test('phone inbox: an urgent card arriving above the cards takes no tap meant for the card under it', { timeout: 120000 }, async (t) => {
  const s = await start(t);
  const refs = [];
  for (let i = 0; i < 4; i++) refs.push(await actionCard(s.ctx, `Proof for Taylor ${i}`));
  const page = await (await s.browser.newContext(PHONE)).newPage();
  await page.goto(`${s.base}/`);
  await untilSettled(page);
  await shot(page, 'inbox-1-before');
  const target = 'form.answer button[value="Go ahead: Send Taylor the email"]';
  const old = await centre(page, target);
  const u = await s.raise({ ref: refs[0], kind: 'confirm', question: 'Send Taylor the email as drafted?', options: ['Send it', 'Hold it'] });
  await page.locator(`.ucard[data-urgent="${u.id}"]`).filter({ visible: true }).waitFor({ timeout: 8000 });
  await page.touchscreen.tap(old.x, old.y);
  await shot(page, 'inbox-2-urgent-arrived-tap');
  await wait(1200);
  assert.doesNotMatch(s.delivered(), /Send Taylor|do it myself/, 'no card answer');
  assert.equal(s.ctx.db.prepare('SELECT status FROM urgent_asks WHERE id = ?').get(u.id).status, 'open', 'the urgent request was not answered by that tap');
  await pageSettled(page); // nothing covers the buttons once things have settled (an arriving card's entrance has ended)
  assert.deepEqual(await covered(page), []);
  // Settled: a deliberate tap on the urgent answer is taken.
  await steadyTap(page, `.ucard[data-urgent="${u.id}"] button[value="Hold it"]`);
  await page.waitForFunction((id) => !document.querySelector(`.ucard[data-urgent="${id}"]`), u.id, { timeout: 5000 });
  assert.equal(s.ctx.db.prepare('SELECT answer FROM urgent_asks WHERE id = ?').get(u.id).answer, 'Hold it');
  await shot(page, 'inbox-3-answered');
});

test('phone task page: the urgent dock appearing takes no tap meant for what was under it, and never covers the card\'s buttons', { timeout: 120000 }, async (t) => {
  const s = await start(t);
  // A long card and the shortest one (no summary, no context): the buttons sit highest on that one.
  const full = await actionCard(s.ctx);
  const tk = await s.ctx.tasks.create({ brand: 'SC', title: 'Send it?', brief: 'b', start: false });
  s.ctx.tasks.update(tk.ref, { status: 'needs_you', needs: 'OK it', action: 'Send the email' });
  for (const ref of [full, tk.ref]) {
    const page = await (await s.browser.newContext(PHONE)).newPage();
    await page.goto(`${s.base}/t/${ref}`);
    await untilSettled(page);
    const u = await s.raise({ ref, kind: 'confirm', question: 'Send Taylor the email as drafted, low-res images and all?', options: ['Send it', 'Hold it'] });
    const dockBtn = page.locator(`.urgent-dock .ucard[data-urgent="${u.id}"] button[value="Send it"]`);
    await dockBtn.waitFor({ state: 'visible', timeout: 8000 });
    // The finger was going for what sat at the top of the task; the dock's Send it is now there.
    const send = await dockBtn.evaluate((el) => {
      const b = el.getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
    });
    await page.touchscreen.tap(send.x, send.y);
    await shot(page, `dock-${ref}-arrived-tap`);
    await wait(1200);
    assert.equal(s.ctx.db.prepare('SELECT status FROM urgent_asks WHERE id = ?').get(u.id).status, 'open', 'a tap as the dock appeared did not answer it');
    assert.doesNotMatch(s.delivered(), /Go ahead|do it myself/);
    await pageSettled(page); // nothing covers the buttons once things have settled (an arriving card's entrance has ended)
    await pageSettled(page); // nothing covers the buttons once things have settled (an arriving card's entrance has ended)
  assert.deepEqual(await covered(page), [], "the dock never sits over the card's buttons");
    await shot(page, `dock-${ref}-settled`);
    // Settled: the dock's answer is taken.
    await steadyTap(page, `.urgent-dock .ucard[data-urgent="${u.id}"] button[value="Send it"]`);
    await until(() => s.ctx.db.prepare('SELECT status FROM urgent_asks WHERE id = ?').get(u.id).status === 'answered');
    await page.close();
  }
});

test('phone inbox: the list scrolled by the page (not the owner) under a still finger takes no tap', { timeout: 120000 }, async (t) => {
  const s = await start(t);
  for (let i = 0; i < 4; i++) await actionCard(s.ctx, `Proof for Taylor ${i}`);
  const page = await (await s.browser.newContext(PHONE)).newPage();
  await page.goto(`${s.base}/`);
  await untilSettled(page);
  const sel = 'form.answer button[value="Go ahead: Send Taylor the email"]';
  const aim = await centre(page, sel);
  // The page scrolls whatever area holds the cards by itself, by 120px.
  const moved = await page.evaluate((q) => {
    const b = [...document.querySelectorAll(q)].find((x) => x.offsetParent);
    let n = b.parentElement;
    while (n && n !== document.body && !(n.scrollHeight > n.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(n).overflowY))) n = n.parentElement;
    const area = n && n !== document.body ? n : document.scrollingElement;
    const y0 = b.getBoundingClientRect().top;
    area.scrollTop += 120;
    return y0 - b.getBoundingClientRect().top;
  }, sel);
  assert.ok(moved > 20, `the cards moved under the finger (${moved}px)`);
  // The finger comes down where the button has just slid to.
  await page.touchscreen.tap(aim.x, aim.y - moved);
  await wait(1000);
  assert.doesNotMatch(s.delivered(), /Send Taylor|do it myself/, 'a tap as the page scrolled itself took nothing');
  await steadyTap(page, sel);
  await until(() => /Go ahead: Send Taylor the email/.test(s.delivered()));
});

test('phone: a button that stayed where it was takes the tap, whatever changed round it', { timeout: 120000 }, async (t) => {
  const s = await start(t);
  const ref = await actionCard(s.ctx);
  const page = await (await s.browser.newContext(PHONE)).newPage();
  const sel = 'form.answer button[value="Go ahead: Send Taylor the email"]';
  await page.goto(`${s.base}/t/${ref}`);
  await untilSettled(page);
  // The line from the task before going: the message box gives back the room it had made for it.
  await page.evaluate(() => {
    document.documentElement.dataset.lines = 'composer';
    document.documentElement.style.setProperty('--lines-h', '60px');
  });
  await wait(1300);
  const before = await centre(page, sel);
  const room = () => page.evaluate(() => document.querySelector('.task-top').clientHeight);
  const was = await room();
  await page.evaluate(() => {
    delete document.documentElement.dataset.lines;
    document.documentElement.style.removeProperty('--lines-h');
  });
  await wait(100);
  const after = await centre(page, sel);
  assert.ok(Math.abs(after.y - before.y) < 2, 'the button did not move');
  assert.notEqual(await room(), was, 'though the room it is in did');
  await page.touchscreen.tap(after.x, after.y);
  await until(() => /Go ahead: Send Taylor the email/.test(s.delivered()));
});

test('phone list: rows added above with the scroll moved to match do not cost a tap', { timeout: 120000 }, async (t) => {
  const s = await start(t);
  const ref = await actionCard(s.ctx);
  const page = await (await s.browser.newContext(PHONE)).newPage();
  const sel = `form.answer[action="/t/${ref}/message"] button[value="Go ahead: Send Taylor the email"]`;
  await page.goto(`${s.base}/?tab=needs_you`);
  await page.evaluate(() => {
    const pad = (h) => Object.assign(document.createElement('div'), { style: `height:${h}px` });
    for (const e of [document.documentElement, document.body]) e.style.overflowAnchor = 'none'; // the page moves the scroll, not the browser
    document.querySelector('[data-live-list]').prepend(pad(600));
    document.querySelector('[data-live-list]').append(pad(1500));
    window.scrollTo(0, 500);
  });
  await wait(300);
  await untilSettled(page);
  const before = await centre(page, sel);
  await page.evaluate(() => {
    document.querySelector('[data-live-list]').prepend(Object.assign(document.createElement('div'), { style: 'height:200px' }));
    window.scrollBy(0, 200);
  });
  await wait(100);
  const after = await centre(page, sel);
  assert.ok(Math.abs(after.y - before.y) < 2, `the button did not move (${before.y} to ${after.y})`);
  await page.touchscreen.tap(after.x, after.y);
  await until(() => /Go ahead: Send Taylor the email/.test(s.delivered()));
});
