/* global document, innerHeight, location, getComputedStyle, window */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { pageSettled, quiet, setup } from './helpers.js';

// On a phone a review or decision card is a drawer over the task: it opens full screen the first time
// the card shows, folds to one bar with a tap (or the phone's Back), so the conversation and the message
// box have the screen, stays folded through reloads and live refreshes, and opens again for a new card.
// Desktop keeps the card in the header as before. Real app, real stylesheet, Chrome at the owner's own
// phone size (448x518) and a desktop.

const CHROME = '/usr/bin/google-chrome';
const PHONE = { viewport: { width: 448, height: 518 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (Linux; Android 15; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36' };
const SHOTS = process.env.SHOTS_DIR;
const shot = (page, name) => (SHOTS ? page.screenshot({ path: `${SHOTS}/${name}.png` }) : null);
const LONG = Array.from({ length: 30 }, (_, i) => `Point ${i + 1}: the template now uses the built-in way for this part, checked and tested.`).join('\n');

const measure = (page) =>
  page.evaluate(() => {
    const r = (s) => document.querySelector(s)?.getBoundingClientRect() || null;
    const seen = (s) => {
      const el = document.querySelector(s);
      if (!el) return false;
      const b = el.getBoundingClientRect();
      if (!b.width || !b.height || b.bottom <= 0 || b.top >= innerHeight) return false;
      const hit = document.elementFromPoint(b.left + b.width / 2, Math.min(b.top + b.height / 2, innerHeight - 1));
      return !!hit && (el === hit || el.contains(hit));
    };
    return {
      open: document.querySelector('.task').classList.contains('drawer-open'),
      task: r('.task').height,
      top: r('.task-top').height,
      qrun: document.querySelector('.qrun:not([hidden])')?.getBoundingClientRect().height || 0,
      qrunSeen: seen('.qrun:not([hidden]) .btn:not([hidden])'),
      chat: r('.task-scroll').height,
      bar: r('.task-top .drawer-bar')?.height || 0,
      barWhole: (() => {
        const b = r('.task-top .drawer-bar');
        const h = r('.task-top');
        return !!b && b.top >= h.top - 1 && b.bottom <= h.bottom + 1;
      })(),
      clamped: [...document.querySelectorAll('.task-top .decide-card .ctx-body')].some((e) => e.scrollHeight > e.clientHeight + 2),
      barSeen: seen('.task-top .drawer-bar'),
      closeSeen: seen('.drawer-foot > .drawer-close'),
      answerSeen: seen('.task-top .decide-box .answer .btn'),
      composerSeen: seen('.task .composer textarea'),
      composerBottom: r('.task .composer')?.bottom ?? 1e9,
      vh: innerHeight,
      path: location.pathname,
    };
  });

test('a review or decision card is a drawer on phones: open first, folds to a bar, Back folds it, desktop unchanged', { timeout: 180000, skip: !fs.existsSync(CHROME) && 'no Chrome' }, async (t) => {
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
  const rev = await ctx.tasks.create({ brand: 'SC', title: 'Prepare for the intro call with the new client', brief: 'b', request: 'Please sort this out.', start: false });
  ctx.tasks.update(rev.ref, { status: 'review', summary: 'Deep dive done: four places now use the built-in features.', purpose: 'You wanted the setup built on what the platform already does.', result: LONG, next_step: 'nothing' });
  const dec = await ctx.tasks.create({ brand: 'SC', title: 'Pick the banner size', brief: 'b', request: 'Please sort this out.', start: false });
  ctx.tasks.update(dec.ref, { status: 'needs_you', needs: 'Which banner size should go on the order?', context: LONG, options: ['850mm', '1000mm'] });

  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  t.after(() => browser.close());
  const faults = [];
  const c = await browser.newContext({ ...PHONE, serviceWorkers: 'block' });
  const page = await c.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  for (const tk of [rev, dec]) {
    const what = tk === rev ? 'review' : 'decision';
    await page.goto(`${base}/`, { waitUntil: 'networkidle' });
    await page.goto(`${base}/t/${tk.ref}`, { waitUntil: 'networkidle' });
    await pageSettled(page);
    await shot(page, `${what}-open`);
    let m = await measure(page);
    if (!m.open) faults.push(`${what}: drawer not open the first time the card shows`);
    if (m.qrun && !m.qrunSeen) faults.push(`${what}: the Next bar is hidden under the open drawer`);
    if (m.top + m.qrun + 52 < m.task - 2) faults.push(`${what}: open drawer covers ${Math.round(m.top)} of ${Math.round(m.task)}px`);
    if (m.clamped) faults.push(`${what}: the open drawer still cuts the card's text short`);
    if (!m.closeSeen) faults.push(`${what}: close button not on screen while open`);

    await page.tap('.drawer-foot > .drawer-close');
    await pageSettled(page);
    await shot(page, `${what}-folded`);
    m = await measure(page);
    if (m.open) faults.push(`${what}: close button did not fold the drawer`);
    if (!m.barSeen || !m.barWhole) faults.push(`${what}: folded bar not wholly on screen`);
    if (m.bar > 72) faults.push(`${what}: folded bar ${Math.round(m.bar)}px tall`);
    if (!m.composerSeen || m.composerBottom > m.vh + 1) faults.push(`${what}: message box not in view with the drawer folded`);
    if (m.chat < 0.4 * m.task) faults.push(`${what}: conversation only ${Math.round(m.chat)}px of ${Math.round(m.task)}px with the drawer folded`);
    if (m.path !== `/t/${tk.ref}`) faults.push(`${what}: closing left the task page (${m.path})`);

    // An urgent request docked above the task takes much of the screen: the folded bar stays whole.
    await page.evaluate(() => {
      document.documentElement.classList.add('has-udock');
      document.documentElement.style.setProperty('--udock', '229px');
    });
    await page.waitForTimeout(100);
    m = await measure(page);
    if (!m.barSeen || !m.barWhole) faults.push(`${what}: folded bar cut off under an urgent request`);
    await page.evaluate(() => {
      document.documentElement.classList.remove('has-udock');
      document.documentElement.style.removeProperty('--udock');
    });

    await page.reload({ waitUntil: 'networkidle' });
    await pageSettled(page);
    m = await measure(page);
    if (m.open) faults.push(`${what}: a closed drawer opened again on reload`);

    await page.tap('.task-top .drawer-bar');
    await pageSettled(page);
    m = await measure(page);
    if (!m.open) faults.push(`${what}: tapping the bar did not open the drawer`);
    await page.goBack();
    await page.waitForTimeout(400);
    await pageSettled(page);
    m = await measure(page);
    if (m.open) faults.push(`${what}: Back did not fold the drawer`);
    if (m.path !== `/t/${tk.ref}`) faults.push(`${what}: Back left the task page (${m.path})`);
  }

  // A new card on the same task opens again, but never over words being typed.
  await page.fill('.task .composer textarea', 'half a reply');
  ctx.tasks.update(dec.ref, { needs: 'Which banner size, now the venue has replied?', options: ['850mm', '1000mm'] });
  await page.waitForFunction(() => /venue has replied/.test(document.querySelector('.task-top .drawer-bar')?.textContent || ''), null, { timeout: 15000 }).catch(() => faults.push('new card did not arrive live'));
  if ((await measure(page)).open) faults.push('a new card opened over words being typed');
  await page.fill('.task .composer textarea', '');
  await page.evaluate(() => document.activeElement?.blur());
  await page.reload({ waitUntil: 'networkidle' });
  await pageSettled(page);
  if (!(await measure(page)).open) faults.push('a new card did not open the drawer');

  // Desktop: the card sits in the header as before, no bar, no close button.
  const d = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  const dp = await d.newPage();
  dp.on('pageerror', (e) => errors.push(e.message));
  await dp.goto(`${base}/t/${rev.ref}`, { waitUntil: 'networkidle' });
  await pageSettled(dp);
  await shot(dp, 'desktop-review');
  const dm = await dp.evaluate(() => ({
    bar: getComputedStyle(document.querySelector('.task-top .drawer-bar')).display,
    close: getComputedStyle(document.querySelector('.task > .drawer-foot')).display,
    card: document.querySelector('.task-top .review-card').getBoundingClientRect().height,
    chat: document.querySelector('.task-scroll').getBoundingClientRect().height,
  }));
  if (dm.bar !== 'none' || dm.close !== 'none') faults.push(`desktop shows drawer controls (${dm.bar}/${dm.close})`);
  if (dm.card < 80) faults.push('desktop review card not shown');
  if (dm.chat < 200) faults.push(`desktop conversation squeezed to ${dm.chat}px`);

  assert.deepEqual(errors, []);
  assert.deepEqual(faults, []);
});

// In the phone app the bridge owns Android back (public/native-bridge.js): with a task's card open, back must fold
// the card and stay on the task, as Back does in a browser. The app's own pages (app user agent) with a stub
// Capacitor whose App plugin records the bridge's backButton listener, which the test then presses.
test('in the phone app, Android back with a task card open folds the card and stays on the task', { timeout: 120000, skip: !fs.existsSync(CHROME) && 'no Chrome' }, async (t) => {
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
  const dec = await ctx.tasks.create({ brand: 'SC', title: 'Pick the banner size', brief: 'b', request: 'Please sort this out.', start: false });
  ctx.tasks.update(dec.ref, { status: 'needs_you', needs: 'Which banner size should go on the order?', context: 'Two sizes fit the stand.', options: ['850mm', '1000mm'] });
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  t.after(() => browser.close());
  const c = await browser.newContext({ ...PHONE, userAgent: `${PHONE.userAgent} AppShell/techteamup/1.0.1`, serviceWorkers: 'block' });
  await c.addInitScript(() => {
    const listeners = {};
    const plugin = (name) => ({
      addListener: async (ev, fn) => {
        (listeners[`${name}.${ev}`] ||= []).push(fn);
        return { remove: async () => { listeners[`${name}.${ev}`] = (listeners[`${name}.${ev}`] || []).filter((f) => f !== fn); } };
      },
      removeAllListeners: async () => {},
    });
    const App = { ...plugin('App'), minimizeApp: async () => { window.__minimised = (window.__minimised || 0) + 1; }, exitApp: async () => {} };
    window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android', Plugins: { App } };
    window.__pressBack = () => (listeners['App.backButton'] || []).forEach((f) => f({ canGoBack: true }));
  });
  const page = await c.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${base}/`, { waitUntil: 'networkidle' });
  await page.goto(`${base}/t/${dec.ref}`, { waitUntil: 'networkidle' });
  await pageSettled(page);
  await page.waitForFunction(() => window.NativeBridge && document.querySelector('.task')?.classList.contains('drawer-open'), null, { timeout: 10000 });
  await page.waitForTimeout(1500); // the bridge re-attaches its listeners after load
  // What is open over the card closes first, and the card stays as it was: a picture opened from it, then a panel.
  const above = () => page.evaluate(() => ({ card: document.querySelector('.task').classList.contains('drawer-open'), over: document.querySelectorAll('dialog[open], .viewer').length }));
  const opens = {
    picture: () => page.evaluate(async () => {
      const base = document.querySelector('script[src*="native-bridge.js"]').src.replace('native-bridge.js', '');
      (await import(`${base}viewer.js`)).openViewer([{ key: 'p', src: '/static/icon-192.png', kind: 'image', name: 'Banner', id: null }], 0);
    }),
    panel: () => page.evaluate(() => document.querySelector('dialog').showModal()),
  };
  for (const [what, show] of Object.entries(opens)) {
    await show();
    await page.waitForTimeout(300);
    assert.deepEqual(await above(), { card: true, over: 1 }, `the ${what} is open over the card`);
    await page.evaluate(() => window.__pressBack());
    await page.waitForTimeout(600);
    assert.deepEqual(await above(), { card: true, over: 0 }, `back closes the ${what} and leaves the card open`);
  }
  await page.evaluate(() => window.__pressBack());
  await page.waitForTimeout(600);
  let m = await measure(page);
  assert.equal(m.open, false, 'back folds the open card');
  assert.equal(m.path, `/t/${dec.ref}`, 'and stays on the task');
  // With the card folded, back leaves the task for the list as before.
  await page.evaluate(() => window.__pressBack());
  await page.waitForURL(`${base}/`, { timeout: 10000 });
  m = await page.evaluate(() => location.pathname);
  assert.equal(m, '/');
  assert.deepEqual(errors, []);
});
