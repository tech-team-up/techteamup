/* global window, document */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { createAuth, setOwner } from '../src/auth.js';
import { quiet, setup } from './helpers.js';

// What app pages may use of the browser (src/csp.js PERMISSIONS_POLICY): the microphone for the
// app itself (voice notes and calls), no camera, location, payments or USB for anyone, and a page
// another site opens gets no handle on the app's window (Cross-Origin-Opener-Policy).

const PW = 'correct horse battery staple';

async function serve(t) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-pp-'));
  await setOwner(ctx.db, 'owner@example.test', PW);
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 0 });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, mcpToken: 'mcp-key', log: quiet, setup: { dataDir: dir, addressFixed: false } });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { ...ctx, base: `http://127.0.0.1:${server.address().port}` };
}

test('every answer says what the page may use of the browser and keeps other sites\' windows apart', async (t) => {
  const s = await serve(t);
  for (const p of ['/login', '/setup', '/healthz', '/static/app.css']) {
    const r = await fetch(s.base + p, { redirect: 'manual' });
    assert.equal(r.headers.get('permissions-policy'), 'camera=(), geolocation=(), payment=(), usb=(), microphone=(self)', p);
    assert.equal(r.headers.get('cross-origin-opener-policy'), 'same-origin', p);
  }
});

test('in the browser: the app page can use the microphone (voice notes, calls) and nothing it has no use for', { timeout: 120000 }, async (t) => {
  const s = await serve(t);
  const task = await s.tasks.create({ brand: 'SC', title: 'Mic check', brief: 'x', start: false });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ permissions: ['microphone', 'camera', 'geolocation'] });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${s.base}/login`);
  await page.fill('input[name=email]', 'owner@example.test');
  await page.fill('input[name=password]', PW);
  await Promise.all([page.waitForURL(`${s.base}/`), page.click('form.login-form button')]);
  await page.goto(`${s.base}/t/${task.ref}`);
  const seen = await page.evaluate(async () => {
    const allows = (f) => document.featurePolicy ? document.featurePolicy.allowsFeature(f) : null;
    const tryMedia = async (c) => {
      try {
        const st = await navigator.mediaDevices.getUserMedia(c);
        st.getTracks().forEach((x) => x.stop());
        return 'ok';
      } catch (e) {
        return e.name;
      }
    };
    return {
      mic: allows('microphone'), camera: allows('camera'), geo: allows('geolocation'), payment: allows('payment'), usb: allows('usb'),
      audio: await tryMedia({ audio: true }), video: await tryMedia({ video: true }),
      sw: 'serviceWorker' in navigator, push: 'PushManager' in window,
    };
  });
  assert.deepEqual(seen, { mic: true, camera: false, geo: false, payment: false, usb: false, audio: 'ok', video: 'NotAllowedError', sw: true, push: true });
  assert.deepEqual(errors, []);
});
