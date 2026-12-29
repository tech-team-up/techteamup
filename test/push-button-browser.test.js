/* global document, window, Notification, PushManager */
// "Turn on notifications" over the task list can be closed, stays closed on this device, and My settings
// still has it. Turning them on forgets the close, a question left unanswered leaves the button, and a
// blocked browser is told so in My settings instead of finding nothing there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { chromium } from 'playwright-core';

test('the notifications button can be closed and is still in My settings', { timeout: 120000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-button-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stub = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); }).listen(0, '127.0.0.1');
  await once(stub, 'listening');
  t.after(() => { stub.closeAllConnections(); stub.close(); });
  const child = fork(new URL('./fixtures/later-app.js', import.meta.url), [], { env: { ...process.env, TEST_DB: path.join(dir, 'app.db'), TEST_PORT: '0', TEST_HERMES: `http://127.0.0.1:${stub.address().port}` }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const port = (await once(child, 'message'))[0].port;
  t.after(async () => { child.kill('SIGKILL'); await once(child, 'exit'); });
  const origin = `http://127.0.0.1:${port}`;
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());

  // A browser whose permission and push service the test controls (`perm` before, `answer` when asked).
  // In the app, `phone` is what the phone says when asked to register, and `server` what the token's POST answers.
  async function open({ perm = 'default', answer = 'granted', width = 1440, app = false, phone = 'token', server = { json: { ok: true, push: true } } } = {}) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, ...(app ? { userAgent: 'Mozilla/5.0 (Linux; Android 16) AppShell/techteamup/1.0.0' } : {}) });
    await context.route('**/push/key', (r) => r.fulfill({ json: { key: 'AAAA' } }));
    await context.route('**/push/subscribe', (r) => r.fulfill({ json: { ok: true } }));
    await context.route('**/api/native/push-token', (r) => r.fulfill(server));
    await context.addInitScript(({ perm, answer, app, phone }) => {
      let now = localStorage.getItem('test-perm') || perm;
      if (app) {
        // The phone app: no web push, the phone's own permission through its plugin.
        delete window.PushManager;
        const heard = {};
        const listener = async (event, fn) => { (heard[event] ||= new Set()).add(fn); return { remove: async () => { heard[event].delete(fn); } }; };
        const register = async () => {
          if (phone === 'throws') throw new Error('no push here');
          if (phone === 'silent') return;
          const [event, data] = phone === 'token' ? ['registration', { value: 'a'.repeat(64) }] : ['registrationError', { error: phone }];
          setTimeout(() => (heard[event] || []).forEach((fn) => fn(data)), 50);
        };
        window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android', Plugins: { PushNotifications: {
          checkPermissions: async () => ({ receive: now === 'default' ? 'prompt' : now }),
          requestPermissions: async () => { now = answer; localStorage.setItem('test-perm', now); return { receive: now === 'default' ? 'prompt' : now }; },
          register, addListener: listener, createChannel: async () => {},
        } } };
        return;
      }
      Object.defineProperty(Notification, 'permission', { get: () => now });
      Notification.requestPermission = async () => {
        now = answer;
        localStorage.setItem('test-perm', now);
        return now;
      };
      const sub = { endpoint: 'https://push.example.test/1', toJSON: () => ({ endpoint: 'https://push.example.test/1' }) };
      PushManager.prototype.subscribe = async () => { localStorage.setItem('test-sub', '1'); return sub; };
      PushManager.prototype.getSubscription = async () => (localStorage.getItem('test-sub') ? sub : null);
    }, { perm, answer, app, phone });
    const page = await context.newPage();
    t.after(() => context.close());
    return page;
  }
  const settled = async (page) => {
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.waitForLoadState('networkidle').catch(() => {});
    await page.waitForTimeout(300);
  };
  const go = async (page, to) => { await page.goto(origin + to); await settled(page); };
  const closed = (page) => page.evaluate(() => localStorage.getItem('pushAskClosed'));

  for (const [width, app] of [[1440, false], [390, false], [390, true]]) {
    const page = await open({ width, app });
    await go(page, '/');
    const cta = page.locator('.push-cta');
    await cta.waitFor({ state: 'visible' });
    const x = await page.locator('.push-close').boundingBox();
    const box = await cta.boundingBox();
    assert.ok(x.width >= 40 && x.height >= 40, `a full-size target at ${width}`);
    assert.ok(x.x + x.width <= box.x + box.width + 1, 'the close is inside the button');
    await page.locator('.push-close').click();
    assert.equal(await cta.isVisible(), false, 'closed at once');
    assert.match(await page.locator('.u-toast').textContent(), /My settings/);
    await go(page, '/');
    assert.equal(await cta.isVisible(), false, 'still closed after a reload');

    await go(page, '/settings');
    assert.equal(await cta.isVisible(), true, 'My settings still has it');
    assert.equal(await page.locator('.push-close').count(), 0, 'and there it cannot be closed');
    assert.equal(await page.locator('.push-blocked').isVisible(), false);
    await cta.locator('button').click();
    await cta.waitFor({ state: 'hidden' });
    if (app) await page.waitForFunction(() => !localStorage.getItem('pushAskClosed'));
    assert.equal(await closed(page), null, 'turning them on forgets the close');
  }

  // The browser's question left unanswered: the button is still there to press again.
  const later = await open({ answer: 'default' });
  await go(later, '/settings');
  await later.locator('.push-cta button').click();
  await later.waitForTimeout(200);
  assert.equal(await later.locator('.push-cta').isVisible(), true);

  // Blocked: no button that could do nothing, and My settings says why.
  for (const app of [false, true]) {
    const no = await open({ answer: 'denied', app });
    await go(no, '/settings');
    await no.locator('.push-cta button').click();
    await no.locator('.push-blocked').waitFor({ state: 'visible' });
    assert.equal(await no.locator('.push-cta').isVisible(), false);
    await go(no, '/');
    assert.equal(await no.locator('.push-cta').isVisible(), false);
    await go(no, '/settings');
    assert.equal(await no.locator('.push-blocked').isVisible(), true);
  }

  // In the app, allowed but not registered: it says so, and why. Before, every one of these looked switched on.
  for (const [name, how, words] of [
    ['the phone says no', { phone: 'no valid entitlement' }, /couldn't register.*no valid entitlement/],
    ['the phone fails outright', { phone: 'throws' }, /couldn't register.*no push here/],
    ['the server refuses it', { server: { status: 500, json: {} } }, /didn't accept this phone.*\(error 5\d\d\)/],
    ['the relay is out of reach', { server: { json: { ok: true, push: false, reason: 'relay' } } }, /couldn't reach the notification service/],
  ]) {
    const page = await open({ perm: 'granted', width: 390, app: true, ...how });
    await go(page, '/settings');
    await page.locator('.push-state').waitFor({ state: 'visible' });
    assert.match(await page.locator('.push-state').textContent(), words, name);
    assert.equal(await page.locator('.push-cta').isVisible(), false, 'no button that could do nothing');
    await go(page, '/');
    const button = page.locator('.push-cta button').first();
    await button.waitFor({ state: 'visible' });
    assert.equal(await button.textContent(), 'Fix notifications on this phone', name);
    await button.click();
    await page.waitForURL('**/settings#push-state');
    await page.locator('.push-state').waitFor({ state: 'visible' });
    await page.waitForTimeout(300);
    const seen = await page.evaluate(() => { const r = document.querySelector('.push-state').getBoundingClientRect(); const save = document.querySelector('.set-acts:last-child, .my-settings > .set-acts').getBoundingClientRect(); const top = document.elementFromPoint(r.left + 20, r.top + 4); return !!top?.closest('.push-state') && r.bottom <= save.top; });
    assert.ok(seen, 'the whole message is on screen, clear of the bar at the top and of Save');
    await go(page, '/');
    await button.waitFor({ state: 'visible' });
    await page.locator('.push-close').click();
    await go(page, '/');
    await page.waitForTimeout(300);
    assert.equal(await page.locator('.push-cta').isVisible(), false, 'closed, it stays closed while the fault lasts');
  }

  // A phone that never answers counts as failed after 20 seconds, and one that then answers late does not.
  const quiet = await open({ perm: 'granted', width: 390, app: true, phone: 'silent' });
  await quiet.clock.install();
  await quiet.goto(origin + '/settings');
  await quiet.waitForFunction(() => document.documentElement.dataset.ready === '1');
  await quiet.clock.runFor(15000);
  assert.equal(await quiet.locator('.push-state').isVisible(), false, 'given time first');
  await quiet.clock.runFor(10000);
  await quiet.locator('.push-state').waitFor({ state: 'visible' });
  assert.match(await quiet.locator('.push-state').textContent(), /no answer from the phone/);

  // Working, switched off on the server, or no signal: nothing over the task list.
  for (const how of [{}, { server: { json: { ok: true, push: false, reason: 'off' } } }]) {
    const page = await open({ perm: 'granted', width: 390, app: true, ...how });
    await go(page, '/');
    await page.waitForTimeout(300);
    assert.equal(await page.locator('.push-cta').isVisible(), false);
    await go(page, '/settings');
    await page.waitForTimeout(300);
    assert.equal(await page.locator('.push-state').isVisible(), !!how.server, 'My settings says it is switched off on the server');
  }
});
