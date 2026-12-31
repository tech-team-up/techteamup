/* global document, getComputedStyle, innerWidth */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { createConnections } from '../src/connections.js';
import { createSecretBox } from '../src/secretbox.js';
import { setCalls } from '../src/views.js';
import { quiet, setup } from './helpers.js';

const CHROME = '/usr/bin/google-chrome';

// Optional extras on an Android-sized phone, as a new install has them (nothing set up) and once set
// up: the Call button shows dimmed and explains itself, the Connections page offers the speech-to-text
// choices and shows only the chosen one's fields, and a hosted key is tested and saved from the page.
// SHOTS_DIR keeps a screenshot of each screen.
test('optional extras on a phone: calls and voice notes are visible before set-up, and set up from the page', { timeout: 120000, skip: !fs.existsSync(CHROME) && 'no Chrome' }, async (t) => {
  const shots = process.env.SHOTS_DIR || '';
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/v1/listen')) return new Response('{"results":{"channels":[{"alternatives":[{"transcript":""}]}]}}', { status: opts.headers?.authorization === 'Token dg-good-key' ? 200 : 401 });
    return new Response('', { status: 404 });
  };
  const connections = createConnections({ db: ctx.db, box: createSecretBox(crypto.randomBytes(32)), log: quiet, fetchImpl });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, connections, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  await ctx.tasks.create({ brand: 'SC', project: 'Content', title: 'Phone test', brief: 'b', start: false });

  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  t.after(() => browser.close());
  const phone = await browser.newContext({
    viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.6, isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36',
  });
  const page = await phone.newPage();
  const shot = async (name) => shots && (await page.screenshot({ path: path.join(shots, `${name}.png`) }));

  // Nothing set up: the task's Call button is there, dimmed, and a tap explains instead of ringing.
  setCalls(false);
  await page.goto(`${base}/`);
  const top = page.locator('header.top [data-call]');
  assert.ok(await top.isVisible(), 'the top bar has the Call about all your work, dimmed');
  assert.equal(await top.evaluate((el) => getComputedStyle(el).opacity), '0.72'); // quieter, and still readable
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'the top bar still fits the phone');
  await shot('0-inbox-calls-not-set-up');
  await page.goto(`${base}/t/SC-1`);
  const call = page.locator('.task-head .call-btn');
  assert.ok(await call.isVisible(), 'the Call button shows before calls are set up');
  assert.equal(await call.evaluate((el) => getComputedStyle(el).opacity), '0.72'); // quieter, and still readable
  await shot('1-task-calls-not-set-up');
  await call.tap();
  const dlg = page.locator('[data-call-off-dlg]');
  await dlg.waitFor({ state: 'visible' });
  assert.match(await dlg.innerText(), /Voice calls aren't set up yet/);
  assert.equal(await page.locator('.call-screen, [data-call-view]').count(), 0, 'no call was started');
  await shot('2-call-explains');
  await page.locator('[data-call-off-dlg] a', { hasText: 'Set up voice calls' }).tap();
  await page.waitForURL(/\/admin\/connections#c-voice$/);

  // The Connections page: speech-to-text offers its three choices, each with only its own fields.
  assert.ok(await page.locator('#c-voice .svc-form').isVisible(), 'the link opened its card');
  const card = page.locator('#c-transcribe');
  await card.locator('summary.svc-head').tap();
  await card.scrollIntoViewIfNeeded();
  assert.match(await card.innerText(), /This server: \d+ CPU threads/);
  const shown = () => card.locator('label.set-field:visible').evaluateAll((ls) => ls.map((l) => l.getAttribute('for')));
  assert.deepEqual(await shown(), ['transcribe-provider', 'transcribe-url', 'transcribe-token', 'transcribe-language', 'transcribe-words']);
  await shot('3-connections-whisper');
  await card.locator('select[name=provider]').selectOption('deepgram');
  assert.deepEqual(await shown(), ['transcribe-provider', 'transcribe-dg_url', 'transcribe-dg_key', 'transcribe-language', 'transcribe-words']);
  assert.equal(await card.locator('input[name=url]').isDisabled(), true, 'the hidden Whisper address is not sent');
  await card.locator('select[name=provider]').selectOption('openai');
  assert.deepEqual(await shown(), ['transcribe-provider', 'transcribe-api_url', 'transcribe-api_key', 'transcribe-model', 'transcribe-language', 'transcribe-words']);
  await card.locator('select[name=provider]').selectOption('deepgram');
  await card.locator('input[name=dg_key]').fill('dg-wrong-key');
  await shot('4-connections-deepgram');
  await card.locator('button', { hasText: 'Test and connect' }).tap();
  await page.waitForLoadState();
  assert.match(await page.locator('.set-err').innerText(), /did not accept that key/);
  const card2 = page.locator('#c-transcribe');
  await card2.locator('select[name=provider]').selectOption('deepgram');
  await card2.locator('input[name=dg_key]').fill('dg-good-key');
  await card2.locator('button', { hasText: 'Test and connect' }).tap();
  await page.waitForURL(/ok=/);
  assert.match(await page.locator('.set-ok').innerText(), /Deepgram \(api\.deepgram\.com\) typed up a test recording with nova-3/);
  assert.equal(connections.config('transcribe').provider, 'deepgram');
  assert.equal(connections.config('transcribe').dg_key, 'dg-good-key');
  // Once connected the card opens on Deepgram, its key saved and hidden.
  const card3 = page.locator('#c-transcribe');
  assert.match(await card3.locator('.pill').innerText(), /Connected/);
  await card3.locator('summary', { hasText: 'Change settings' }).tap();
  assert.equal(await card3.locator('select[name=provider]').inputValue(), 'deepgram');
  assert.match(await card3.innerText(), /Saved \(hidden\)/);
  await card3.scrollIntoViewIfNeeded();
  await shot('5-connections-connected');

  // Calls set up: the button rings (no explanation dialog on the page).
  setCalls(true);
  t.after(() => setCalls(false));
  await page.goto(`${base}/t/SC-1`);
  assert.equal(await page.locator('.task-head .call-btn').evaluate((el) => getComputedStyle(el).opacity), '1');
  assert.equal(await page.locator('[data-call-off-dlg]').count(), 0);
  assert.equal(await page.locator('[data-call-off]').count(), 0);
  await shot('6-task-calls-set-up');
});
