import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { quiet, setup } from './helpers.js';

// An answer must never need two taps. The first tap was taken (the task
// went to Done), but a list refresh asked for just before the tap came back just after it and put
// the card back, its Approve button with it, so the owner tapped again. On a busy inbox the list is
// fetched about once a second, so that overlap was common; on the task page the view asked before
// the tap was even the one the tap's own refresh waited for, and stayed. Every answer button had the
// same fault (Send the email, an option, Approve on the task page).
//
// Here the real app runs in Chrome at desktop and Android phone size. A refresh is made to start
// before the tap (a change elsewhere, as the live stream announces) and its answer, rendered by the
// server before the tap, is held until the tap's own request has completed: the worst real order.
// The tapped decision must never come back on screen, the change must have landed once, and the
// page must still catch up with the server (the card goes).

const CHROME = '/usr/bin/google-chrome';
const SCREENS = [
  { name: 'desktop-1440', context: { viewport: { width: 1440, height: 900 } } },
  { name: 'android-412', context: { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.6, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (Linux; Android 15; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36' } },
];

async function until(fn, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`${what}: not in time`);
}

test('a refresh asked before a tap never brings the tapped card back (list and task page, desktop and phone)', { timeout: 240000, skip: !fs.existsSync(CHROME) && 'no Chrome' }, async (t) => {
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
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  t.after(() => browser.close());
  // Something else changes (another task moves on): the live stream tells every page.
  const other = await ctx.tasks.create({ brand: 'SC', title: 'Something else', brief: 'b', start: false });
  let bump = 0;
  // On the list, another task's change; on the task page, a change to this one that keeps its decision.
  const elsewhere = (ref, where) => ctx.tasks.update(where === 'list' ? other.ref : ref, { summary: `moved on ${++bump}` });

  const make = async (kind) => {
    const tk = await ctx.tasks.create({ brand: 'SC', title: `Proof ${kind}`, brief: 'b', start: false });
    if (kind === 'review') ctx.tasks.update(tk.ref, { status: 'review', summary: 'Proof sent', result: 'r', purpose: 'p', next_step: 'nothing' });
    if (kind === 'action') ctx.tasks.update(tk.ref, { status: 'needs_you', needs: 'OK the email to Jordan', context: 'The email', action: 'Send the email' });
    if (kind === 'option') ctx.tasks.update(tk.ref, { status: 'needs_you', needs: 'Which proof?', options: ['Version A', 'Version B'] });
    return tk.ref;
  };
  const CASES = [
    { kind: 'review', where: 'list', label: 'Approve', landed: (ref) => getTask(ctx.db, ref).status === 'done' },
    { kind: 'action', where: 'list', label: 'Send the email', landed: (ref) => getTask(ctx.db, ref).status !== 'needs_you' },
    { kind: 'option', where: 'list', label: 'Version A', landed: (ref) => getTask(ctx.db, ref).status !== 'needs_you' },
    { kind: 'review', where: 'task', label: 'Approve', landed: (ref) => getTask(ctx.db, ref).status === 'done' },
  ];

  const cameBack = [];
  for (const sc of SCREENS) {
    for (const cs of CASES) {
      const ref = await make(cs.kind);
      const what = `${sc.name} ${cs.where} "${cs.label}"`;
      const c = await browser.newContext(sc.context);
      const page = await c.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      const refresh = cs.where === 'list' ? '/live-list' : `/t/${ref}/partial`;
      let armed = false;
      let held = false;
      let tapDone;
      const tapped = new Promise((r) => (tapDone = r));
      const posts = [];
      await page.route('**/*', async (route) => {
        const req = route.request();
        const u = new URL(req.url());
        if (req.method() === 'POST' && u.pathname.startsWith(`/t/${ref}/`)) {
          posts.push(u.pathname);
          const resp = await route.fetch();
          await route.fulfill({ response: resp });
          setTimeout(tapDone, 20);
          return;
        }
        if (armed && !held && req.method() === 'GET' && u.pathname === refresh) {
          held = true;
          const resp = await route.fetch(); // rendered by the server now, before the tap
          await tapped;
          return route.fulfill({ response: resp });
        }
        return route.continue();
      });
      await page.goto(cs.where === 'list' ? `${base}/?tab=needs_you` : `${base}/t/${ref}`);
      const scope = cs.where === 'list' ? `[data-live-list] article.card:has(a.card-link[data-task="${ref}"])` : '.task-top';
      const button = page.locator(`${scope} button`, { hasText: cs.label });
      await button.first().waitFor({ state: 'visible', timeout: 15000 });
      await page.waitForTimeout(1200); // the tap guard's settle time: the card has been still
      // Watch the decision on every frame from here on.
      await page.evaluate(({ scope, label }) => {
        /* global window, document, requestAnimationFrame */
        window.__back = [];
        let gone = false;
        const tick = () => {
          const shown = [...document.querySelectorAll(`${scope} button`)].some((b) => b.offsetParent && b.textContent.includes(label) && !b.disabled);
          if (window.__tapped && !shown) gone = true;
          if (gone && shown) window.__back.push(Date.now());
          requestAnimationFrame(tick);
        };
        tick();
      }, { scope, label: cs.label });
      armed = true;
      elsewhere(ref, cs.where);
      await until(() => held, 10000, `${what}: a refresh starting before the tap`);
      const box = await button.first().boundingBox();
      await page.evaluate(() => (window.__tapped = true));
      if (sc.context.hasTouch) await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
      else await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await until(() => cs.landed(ref), 5000, `${what}: the tap reaching the app`);
      await page.waitForTimeout(1500); // the held refresh has come back and the page has caught up
      // On a phone, Approve on the task page moves on to the inbox by itself: there the card must be gone.
      const back = await page.evaluate(() => window.__back?.length ?? -1);
      if (back > 0) cameBack.push(what);
      assert.equal(posts.length, 1, `${what}: one tap, one request (${posts.join(', ')})`);
      const card = `[data-live-list] article.card:has(a.card-link[data-task="${ref}"])`;
      if (back < 0) {
        assert.notEqual(new URL(page.url()).pathname, `/t/${ref}`, `${what}: left the page only by moving on`);
        await page.waitForTimeout(1000);
        assert.equal(await page.locator(card).count(), 0, `${what}: the inbox it moved on to shows the card again`);
      } else if (cs.where === 'list') {
        await until(async () => !(await page.locator(scope).count()), 5000, `${what}: the card leaving the list`);
      } else {
        await until(async () => !(await button.count()), 5000, `${what}: Approve leaving the task page`);
      }
      assert.deepEqual(errors, [], `${what}: page errors`);
      await c.close();
    }
  }
  assert.deepEqual(cameBack, [], 'the tapped decision came back on screen after the tap was taken');
});

test('every answer says which change it stands at; an owner change moves it on', async (t) => {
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
  const base = `http://127.0.0.1:${server.address().port}`;
  const tk = await ctx.tasks.create({ brand: 'SC', title: 'Proof', brief: 'b', start: false });
  ctx.tasks.update(tk.ref, { status: 'review', summary: 's', result: 'r', purpose: 'p', next_step: 'nothing' });
  const gen = (r) => {
    const m = /^([0-9a-z]+)\.(\d+)$/.exec(r.headers.get('x-ttu-gen') || '');
    assert.ok(m, `stamp on ${r.url}`);
    return { boot: m[1], n: Number(m[2]) };
  };
  const before = gen(await fetch(`${base}/live-list?path=/`));
  const approve = gen(await fetch(`${base}/t/${tk.ref}/approve`, { method: 'POST', headers: { Accept: 'application/json', Origin: base } }));
  const after = gen(await fetch(`${base}/live-list?path=/`));
  assert.equal(approve.boot, before.boot);
  assert.ok(approve.n > before.n, 'the change stands after anything asked before it');
  assert.ok(after.n >= approve.n, 'anything asked after it is at least as new');
});
