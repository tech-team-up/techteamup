/* global document, innerHeight, location, getComputedStyle, NodeFilter */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { pageReady, quiet, setup } from './helpers.js';

// A card on a task where nothing has been said yet has no conversation to make room for. It takes that
// space itself, whole, with its answers and the message box in view, so there is no drawer to close onto an
// empty screen. The first words sent bring the conversation, and the card its bar. With a conversation, the
// folded bar and the title show two lines, not a cut-off one. Real app and stylesheet in Chrome.

const CHROME = '/usr/bin/google-chrome';
const SKIP = !fs.existsSync(CHROME) && 'no Chrome';
const PHONE = { deviceScaleFactor: 1, isMobile: true, hasTouch: true, serviceWorkers: 'block' };
const SCREENS = [
  { name: 'phone-448x907', phone: true, c: { viewport: { width: 448, height: 907 }, ...PHONE } },
  { name: 'phone-448x518', phone: true, c: { viewport: { width: 448, height: 518 }, ...PHONE } },
  { name: 'phone-360x640', phone: true, c: { viewport: { width: 360, height: 640 }, ...PHONE } },
  { name: 'desktop-1440x900', phone: false, c: { viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' } },
];
const SHOTS = process.env.SHOTS_DIR;
const shot = (page, name) => (SHOTS ? page.screenshot({ path: `${SHOTS}/${name}.png` }) : null);
const MAIL = `From: Alex <alex@example.com>\nTo: sam@example.com\nSubject: Re: course\n\n\`\`\`The email\nHi Sam,\n\n${'The course covers everything you need, and you can take it at your own pace on a phone or a computer. '.repeat(9)}\n\nLAST LINE OF THE EMAIL\n\`\`\``;
const NEEDS = 'Approve the reply to Sam, who wants to buy the course and asked three questions first';

const look = (page) =>
  page.evaluate(() => {
    const box = (s) => {
      const e = document.querySelector(s);
      const b = e?.getBoundingClientRect();
      return b && b.width && b.height ? { top: b.top, bottom: b.bottom, h: b.height } : null;
    };
    const hit = (s) => {
      const e = document.querySelector(s);
      const b = e?.getBoundingClientRect();
      if (!b || !b.width || b.top < 0 || b.bottom > innerHeight + 1) return false;
      const at = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      return !!at && (e === at || e.contains(at));
    };
    const root = document.querySelector('.task');
    return {
      solo: root.classList.contains('solo'),
      open: root.classList.contains('drawer-open'),
      top: box('.task-top'),
      chat: box('.task-scroll'),
      composer: box('.task .composer'),
      foot: box('.drawer-foot'),
      bar: box('.drawer-bar'),
      title: box('.title-row'),
      answer: hit('.decide-box .answer .btn'),
      write: hit('.task .composer textarea'),
      faded: [...document.querySelectorAll('.decide-card .context, .decide-card .ctx-body')].some((e) => getComputedStyle(e).maskImage !== 'none'),
      box: box('.composer textarea')?.h,
      cut: [...document.querySelectorAll('.decide-card .ctx-body')].some((e) => e.scrollHeight > e.clientHeight + 2),
      sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      path: location.pathname,
    };
  });

async function start(t) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  t.after(() => browser.close());
  return { ...ctx, base: `http://127.0.0.1:${server.address().port}`, browser };
}
// A finger where the button shows: Playwright's own tap may scroll the page first, which the tap guard rightly refuses.
const press = async (page, sel) => {
  const b = await page.locator(sel).boundingBox();
  await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
};
const settle = (page) => page.evaluate(async () => {
  await document.fonts?.ready;
  await new Promise((r) => setTimeout(r, 300));
});
const go = async (page, url) => {
  await page.goto(url, { waitUntil: 'load' });
  await pageReady(page);
  await settle(page);
};

test('a card with no conversation behind it takes the whole space, with its answers and the message box in view', { timeout: 180000, skip: SKIP }, async (t) => {
  const { tasks, base, browser } = await start(t);
  const dec = await tasks.create({ brand: 'SC', title: 'Reply to Sam: course questions before booking a place', brief: 'b', start: false });
  tasks.update(dec.ref, { status: 'needs_you', summary: 'Drafted, not sent.', needs: NEEDS, context: MAIL, action: 'Send the email' });
  const rev = await tasks.create({ brand: 'SC', title: 'Tidy the price list', brief: 'b', start: false });
  tasks.update(rev.ref, { status: 'review', summary: 'Tidied.', purpose: 'A price list that is easy to read.', result: 'Every line checked.', next_step: 'nothing' });
  const set = await tasks.create({ brand: 'SC', title: 'Two choices for the stand', brief: 'b', start: false });
  tasks.update(set.ref, { status: 'needs_you', needs: '2 choices for the stand', questions: [{ question: 'Which size?', context: 'Both fit.', options: ['Small', 'Large'] }, { question: 'Which colour?', options: ['Red', 'Blue'] }] });
  const faults = [];
  const errors = [];
  for (const s of SCREENS) {
    const c = await browser.newContext(s.c);
    const page = await c.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    for (const [what, tk] of [['approval', dec], ['review', rev], ['questions', set]]) {
      await go(page, `${base}/t/${tk.ref}`);
      await shot(page, `${s.name}-${what}`);
      const m = await look(page);
      const at = `${s.name} ${what}`;
      if (!m.solo) faults.push(`${at}: not given the empty conversation's space`);
      if (m.open || m.bar || m.foot) faults.push(`${at}: still a drawer to close`);
      if (m.chat) faults.push(`${at}: ${Math.round(m.chat.h)}px of empty conversation showing`);
      if (!m.answer) faults.push(`${at}: answers not in view`);
      if (m.cut) faults.push(`${at}: the card's text is cut short`);
      if (m.faded) faults.push(`${at}: the card's text fades as if there were more`);
      if (m.box > 50) faults.push(`${at}: the empty message box is ${m.box}px tall`);
      if (m.sideways) faults.push(`${at}: the page slides sideways`);
      // Questions have their own answer box in the card.
      if (what !== 'questions') {
        if (!m.write) faults.push(`${at}: message box not in view`);
        if (m.top && m.composer && m.composer.top - m.top.bottom > 60) faults.push(`${at}: a ${Math.round(m.composer.top - m.top.bottom)}px gap over the message box`);
      }
    }
    // The end of a long email can be read above the pinned answers.
    await go(page, `${base}/t/${dec.ref}`);
    const end = await page.evaluate(() => {
      const top = document.querySelector('.task-top');
      top.scrollTop = top.scrollHeight;
      const w = document.createTreeWalker(document.querySelector('.decide-card'), NodeFilter.SHOW_TEXT);
      while (w.nextNode()) {
        const i = w.currentNode.data.indexOf('LAST LINE');
        if (i < 0) continue;
        const r = document.createRange();
        r.setStart(w.currentNode, i);
        r.setEnd(w.currentNode, i + 9);
        const b = r.getBoundingClientRect();
        const el = document.elementFromPoint(b.left + 5, b.top + b.height / 2);
        return !!el && !el.closest('.answer') && document.querySelector('.decide-card').contains(el);
      }
      return false;
    });
    if (!end) faults.push(`${s.name}: the end of the email can't be scrolled clear of the answers`);
    await c.close();
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(faults, []);
});

test('the first words on the task bring its conversation back, and the card its bar', { timeout: 180000, skip: SKIP }, async (t) => {
  const { tasks, base, browser } = await start(t);
  const make = async (title) => {
    const tk = await tasks.create({ brand: 'SC', title, brief: 'b', start: false });
    tasks.update(tk.ref, { status: 'needs_you', needs: NEEDS, context: MAIL, action: 'Send the email' });
    return tk;
  };
  const c = await browser.newContext(SCREENS[0].c);
  const page = await c.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // Hold every send at the page, so what shows is the page's own doing.
  await page.route('**/message', () => {});
  const said = () => page.waitForFunction(() => document.querySelector('.task-flow .thread > li'), null, { timeout: 15000 });

  // Back leaves the task: there is no card to fold.
  const back = await make('Leave by Back');
  await go(page, `${base}/`);
  await go(page, `${base}/t/${back.ref}`);
  await page.goBack();
  await page.waitForFunction(() => location.pathname === '/', null, { timeout: 15000 });

  // A typed reply.
  const typed = await make('Reply by typing');
  await go(page, `${base}/t/${typed.ref}`);
  await page.fill('.task .composer textarea', 'Say Tuesday instead');
  await page.tap('.task .composer .send');
  await said();
  let m = await look(page);
  assert.ok(!m.solo && !m.open && m.chat && m.bar && m.write, `after a typed reply: ${JSON.stringify(m)}`);
  await shot(page, 'after-typed-reply');

  // A tapped answer.
  const tapped = await make('Reply by a tap');
  await go(page, `${base}/t/${tapped.ref}`);
  await page.waitForTimeout(1200); // a tap on answers that only just appeared is taken for a slip
  await press(page, '.decide-box .answer .btn.primary');
  // The card says what was chosen where its buttons were, before the server has answered.
  await page.locator('.decide-box .answered', { hasText: 'You chose “Send the email”' }).waitFor({ timeout: 5000 });
  assert.equal(await page.locator('.decide-box .answer .btn.primary').isVisible(), false);

  // Read to the end by scrolling, then answer at once: the answers pinned at the foot did not move under the
  // finger, so the tap counts. On a computer too.
  for (const s of [SCREENS[0], SCREENS[3]]) {
    const read = await make(`Read, then answer (${s.name})`);
    const rc = await browser.newContext(s.c);
    const rp = await rc.newPage();
    await rp.route('**/message', () => {});
    await go(rp, `${base}/t/${read.ref}`);
    await rp.waitForTimeout(1200);
    await rp.evaluate(async () => {
      const top = document.querySelector('.task-top');
      const before = top.scrollTop;
      top.dispatchEvent(new Event('wheel', { bubbles: true }));
      top.scrollTop = 150;
      await new Promise((ok) => setTimeout(ok, 150));
      if (top.scrollTop <= before) throw new Error('nothing to scroll');
    });
    await press(rp, '.decide-box .answer .btn.primary');
    await rp.locator('.decide-box .answered').first().waitFor({ timeout: 5000 }).catch(() => assert.fail(`${s.name}: the first tap after scrolling was ignored`));
    await rc.close();
  }

  // Something else arriving while it is being read: the card stays up, now as the drawer.
  const other = await make('A note arrives');
  await go(page, `${base}/t/${other.ref}`);
  await page.evaluate(() => {
    const li = document.createElement('li');
    li.textContent = 'A note';
    document.querySelector('[data-part="thread"]').append(li);
  });
  await page.waitForFunction(() => !document.querySelector('.task').classList.contains('solo'), null, { timeout: 15000 });
  m = await look(page);
  assert.ok(m.open && m.foot, `after a note: ${JSON.stringify(m)}`);
  assert.deepEqual(errors, []);
});

test('with a conversation, the folded bar and the title show two lines on a phone', { timeout: 120000, skip: SKIP }, async (t) => {
  const { tasks, base, browser } = await start(t);
  const tk = await tasks.create({ brand: 'SC', title: 'Reply to Sam: course questions before booking a place on it', brief: 'b', request: 'Please answer Sam.', start: false });
  tasks.update(tk.ref, { status: 'needs_you', needs: NEEDS, context: MAIL, action: 'Send the email' });
  for (const s of SCREENS.filter((x) => x.phone)) {
    const c = await browser.newContext(s.c);
    const page = await c.newPage();
    await go(page, `${base}/t/${tk.ref}`);
    assert.ok((await look(page)).open, `${s.name}: the card opens as a drawer over a conversation`);
    await page.tap('.drawer-foot > .drawer-close');
    await settle(page);
    await shot(page, `${s.name}-folded`);
    const m = await look(page);
    assert.ok(m.bar.top >= m.title.bottom + 6, `${s.name}: the folded bar keeps clear of the title (${JSON.stringify([m.title, m.bar])})`);
    assert.ok(m.chat && m.bar && m.write, `${s.name}: folded, the conversation and message box show`);
    const cut = await page.evaluate(() => ['.drawer-line b', '.title-row h1'].map((q) => {
      const e = document.querySelector(q);
      return { h: e.clientHeight, one: parseFloat(getComputedStyle(e).lineHeight), wide: e.scrollWidth > e.clientWidth + 1 };
    }));
    assert.ok(!cut[0].wide && cut[0].h > cut[0].one * 1.5, `${s.name}: the bar takes two lines (${JSON.stringify(cut)})`);
    if (s.c.viewport.height > 620) assert.ok(!cut[1].wide && cut[1].h > cut[1].one * 1.5, `${s.name}: the title takes two lines (${JSON.stringify(cut)})`);
    await c.close();
  }
});
