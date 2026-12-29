/* global document, window, location */
// Android back in the phone app (public/app-native.js with the shared bridge): the screen before, when there is one;
// never sign-in, a signed-out page or another site; the task list, then away, when nothing is behind.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { createAuth, setOwner } from '../src/auth.js';
import { quiet, setup } from './helpers.js';

const PW = 'correct horse battery staple';
const UA = 'Mozilla/5.0 (Linux; Android 16; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36 AppShell/techteamup/1.0.2';

async function rig(t) {
  const ctx = setup();
  await setOwner(ctx.db, 'owner@example.test', PW);
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 1 });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, mcpToken: 'm', urgentToken: 'u', log: quiet });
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
  const base = `http://localhost:${server.address().port}`;
  browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', timeout: 60_000 });
  const c = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: UA, serviceWorkers: 'block' });
  await c.addInitScript(() => {
    const on = {};
    const App = {
      addListener: async (ev, fn) => {
        (on[ev] ||= []).push(fn);
        return { remove: async () => { on[ev] = on[ev].filter((f) => f !== fn); } };
      },
      minimizeApp: async () => { window.__away = (window.__away || 0) + 1; },
    };
    window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android', Plugins: { App } };
    window.__back = () => on.backButton.forEach((f) => f({ canGoBack: true }));
  });
  const page = await c.newPage();
  const go = async (p) => {
    await page.goto(base + p);
    await page.waitForFunction(() => window.NativeBridge && document.readyState === 'complete');
  };
  const signIn = async () => {
    await page.fill('input[name=email]', 'owner@example.test');
    await page.fill('input[name=password]', PW);
    await Promise.all([page.waitForURL((u) => u.pathname !== '/login'), page.click("form[action='/login'] button:not([type=button])")]);
  };
  // One press of Android back, and the path it ends on.
  const back = async () => {
    await page.waitForFunction(() => window.__back && window.NativeBridge);
    await page.waitForTimeout(400);
    await page.evaluate(() => void setTimeout(window.__back, 10));
    await page.waitForTimeout(900);
    return page.evaluate(() => location.pathname);
  };
  const away = () => page.evaluate(() => window.__away || 0);
  return { ...ctx, base, page, go, signIn, back, away };
}

test('back goes to the screen before, then the list, then puts the app away', { timeout: 120000 }, async (t) => {
  const x = await rig(t);
  await x.go('/login');
  await x.signIn();
  await x.go('/search');
  await x.go('/processes');
  await x.go('/settings');
  assert.equal(await x.back(), '/processes');
  assert.equal(await x.back(), '/search');
  assert.equal(await x.back(), '/', 'the list, not the sign-in page behind it');
  assert.equal(await x.away(), 0);
  assert.equal(await x.back(), '/');
  assert.equal(await x.away(), 1, 'the list puts the app away');
});

test('back never returns to sign-in, to pages from before it, or to another site', { timeout: 120000 }, async (t) => {
  const x = await rig(t);
  await x.go('/login');
  await x.signIn();
  await x.go('/processes');
  await x.go('/login?next=%2Fsearch'); // signed in: sent straight on
  await x.page.context().clearCookies({ name: /ttu_session/ });
  await x.go('/login?next=%2Fsearch');
  await x.signIn();
  assert.equal(new URL(x.page.url()).pathname, '/search');
  assert.equal(await x.back(), '/', 'the list, not sign-in');
  // Another address of the same machine is another site.
  await x.page.goto(x.base.replace('localhost', '127.0.0.1') + '/login');
  await x.go('/search');
  assert.equal(await x.back(), '/');
  assert.equal(new URL(x.page.url()).origin, x.base);
});

test('back passes over the No connection page and a repeat of the page on screen', { timeout: 120000 }, async (t) => {
  const x = await rig(t);
  await x.go('/login');
  await x.signIn();
  await x.go('/search');
  await x.go('/settings');
  await x.page.goto(`${x.base}/offline.html`);
  await x.go('/settings');
  assert.equal(await x.back(), '/search');
  assert.equal(await x.back(), '/');
});

test('an open search box closes first, and the page stays', { timeout: 120000 }, async (t) => {
  const x = await rig(t);
  await x.go('/login');
  await x.signIn();
  await x.go('/search');
  await x.go('/processes');
  await x.page.evaluate(() => {
    const d = document.createElement('dialog');
    document.body.append(d);
    d.showModal();
  });
  assert.equal(await x.back(), '/processes');
  assert.equal(await x.page.evaluate(() => !!document.querySelector('dialog[open]')), false);
  assert.equal(await x.back(), '/search');
});

test('opened from a notification with nothing behind: the list, then away', { timeout: 120000 }, async (t) => {
  const x = await rig(t);
  await x.go('/login');
  await x.signIn();
  const cookies = await x.page.context().cookies();
  const tab = await x.page.context().newPage();
  assert.ok(cookies.length);
  await tab.goto(`${x.base}/settings`);
  await tab.waitForFunction(() => window.NativeBridge && window.__back);
  await tab.waitForTimeout(500);
  await tab.evaluate(() => void setTimeout(window.__back, 10));
  await tab.waitForURL(`${x.base}/`);
  await tab.waitForFunction(() => window.NativeBridge && document.readyState === 'complete');
  await tab.waitForTimeout(500);
  await tab.evaluate(() => window.__back());
  assert.equal(await tab.evaluate(() => window.__away), 1);
});
