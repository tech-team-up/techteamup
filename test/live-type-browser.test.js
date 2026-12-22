/* global document */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import { until } from './helpers.js';

// On a phone the live browser's picture can't open the keyboard, so a type box under it
// sends typing and pasted text straight into the page over the live view link's own connection:
// Send types the text, then moves to the next empty field of the form or presses Enter at the end,
// the small button deletes one character, the box names the field it fills and hides its text while
// that field is a password field, and it says so when the browser can't be reached. On a computer
// (typing and Ctrl+V work in the live view itself) there is no box. Real page and server; the
// Browserbase page and its connection are stand-ins, except in the card form test, where the
// connection drives a real page.

const LIVE = 'https://www.browserbase.com/devtools-fullscreen/inspector.html?wss=connect.euc1.browserbase.com/debug/s1/devtools/page/P1?t=tok&debug=true';

async function appWithTask(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lbtype-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runs = [];
  const stub = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const reply = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    const url = new URL(req.url, 'http://x');
    if (req.method === 'POST' && url.pathname === '/api/sessions') return reply(201, { session: { id: body.id || 'api_1' } });
    if (url.pathname.endsWith('/messages')) return reply(200, { data: [] });
    if (url.pathname.startsWith('/api/sessions/')) return reply(200, { session: {} });
    if (req.method === 'POST' && url.pathname === '/v1/runs') { runs.push(body); return reply(200, { run_id: `run-${runs.length}` }); }
    if (/^\/v1\/runs\/[^/]+$/.test(url.pathname)) return reply(200, { status: 'running' });
    return reply(404, {});
  }).listen(0, '127.0.0.1');
  await once(stub, 'listening');
  t.after(() => { stub.closeAllConnections(); stub.close(); });
  const child = fork(new URL('./fixtures/line-app.js', import.meta.url), [], { env: { ...process.env, TEST_DB: path.join(dir, 'app.db'), TEST_PORT: '0', TEST_HERMES: `http://127.0.0.1:${stub.address().port}` }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  t.after(() => child.kill('SIGKILL'));
  const port = (await once(child, 'message'))[0].port;
  const tool = (name, args) => fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer test' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  }).then((r) => r.json()).then((j) => JSON.parse(j.result.content[0].text));
  const ref = (await tool('task_create', { brand: 'SYS', title: 'Sign in to the account', brief: 'brief' })).ref;
  await until(() => runs.length === 1, 10000);
  await tool('task_update', { ref, status: 'needs_you', needs: 'Type the password in the browser below, then tap Done.', options: ['Done', "Can't do it"], browser: LIVE });
  return { port, ref, tool };
}

async function openPage(t, port, ref, viewport, mobile, onSocket) {
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport, ...(mobile ? { isMobile: true, hasTouch: true } : {}) });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('https://www.browserbase.com/**', (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><body style="margin:0;background:#eee"></body>' }));
  await page.routeWebSocket('wss://connect.euc1.browserbase.com/**', onSocket);
  await page.goto(`http://127.0.0.1:${port}/t/${ref}`);
  await page.waitForSelector('[data-live-browser] iframe');
  return { page, errors };
}

test('typing into the live browser from a phone', { timeout: 120000 }, async (t) => {
  const { port, ref, tool } = await appWithTask(t);
  const sent = [];
  let urlSeen = '';
  const { page, errors } = await openPage(t, port, ref, { width: 412, height: 915 }, true, (ws) => {
    urlSeen = ws.url();
    ws.onMessage((m) => {
      const msg = JSON.parse(m);
      sent.push(msg);
      const step = msg.method === 'Runtime.evaluate' ? JSON.parse(msg.params.expression.match(/\)\(("[a-z]+")\)$/)[1]) : '';
      const field = { field: true, frame: false, label: 'Password', password: true };
      const value = step === 'next' ? { ...field, key: 'Enter' } : { ...field, next: '', enter: true };
      const result = step ? { result: { type: 'object', value } } : {};
      ws.send(JSON.stringify({ id: msg.id, result }));
    });
  });
  const box = page.locator('form[data-lb-type]');
  assert.equal(await box.isVisible(), true, 'type box shows on a phone');
  const shots = process.env.SHOTS_DIR;
  if (shots) { fs.mkdirSync(shots, { recursive: true }); await page.locator('[data-live-browser]').screenshot({ path: path.join(shots, 'live-type-phone.png') }); }

  // Tapping the box asks the page what field is focused: a password field hides the typed text.
  await page.locator('input[name=lbt]').tap();
  await page.waitForFunction(() => document.querySelector('input[name=lbt]').type === 'password');
  assert.equal(await page.locator('[data-lb-hint]').innerText(), 'Goes into \u201cPassword\u201d. Send then presses Enter.');

  // A live update (the agent rewords the card) leaves the box as the page set it: a password field's
  // text stays hidden and the line still names the field.
  await tool('task_update', { ref, needs: 'Type the password in the browser below, then tap Done. Updated.' });
  await page.waitForFunction(() => document.body.innerText.includes('then tap Done. Updated.'));
  assert.equal(await page.locator('input[name=lbt]').getAttribute('type'), 'password');
  assert.equal(await page.locator('[data-lb-hint]').innerText(), 'Goes into \u201cPassword\u201d. Send then presses Enter.');
  assert.equal(urlSeen, 'wss://connect.euc1.browserbase.com/debug/s1/devtools/page/P1?t=tok', 'uses the live view link\'s own page connection');

  await page.locator('input[name=lbt]').fill('Secret pass 1');
  sent.length = 0;
  await page.locator('form[data-lb-type] button[type=submit]').tap();
  await until(() => sent.filter((m) => m.method === 'Input.dispatchKeyEvent').length === 2, 5000);
  assert.deepEqual(sent.slice(0, 5).map((m) => [m.method, m.method === 'Input.insertText' ? m.params.text : m.params.key ?? m.params.expression.slice(-8), m.params.type ?? '']), [
    ['Runtime.evaluate', '("mark")', ''],
    ['Input.insertText', 'Secret pass 1', ''],
    ['Runtime.evaluate', '("next")', ''],
    ['Input.dispatchKeyEvent', 'Enter', 'keyDown'],
    ['Input.dispatchKeyEvent', 'Enter', 'keyUp'],
  ]);
  assert.equal(await page.locator('input[name=lbt]').inputValue(), '', 'box empties after sending');

  sent.length = 0;
  await page.locator('form[data-lb-type] [data-lb-key=Backspace]').tap();
  await until(() => sent.filter((m) => m.method === 'Input.dispatchKeyEvent').length >= 2, 5000);
  assert.deepEqual(sent.filter((m) => m.method === 'Input.dispatchKeyEvent').map((m) => [m.params.key, m.params.type]), [['Backspace', 'keyDown'], ['Backspace', 'keyUp']]);

  // An empty Send just presses Enter (e.g. a Next button that wants Enter).
  sent.length = 0;
  await page.locator('form[data-lb-type] button[type=submit]').tap();
  await until(() => sent.filter((m) => m.method === 'Input.dispatchKeyEvent').length === 2, 5000);
  assert.equal(sent.some((m) => m.method === 'Input.insertText'), false);
  assert.deepEqual(sent.filter((m) => m.method === 'Input.dispatchKeyEvent').map((m) => m.params.key), ['Enter', 'Enter']);
  assert.equal(await page.locator('form[data-lb-type] .warn').count(), 0);
  assert.deepEqual(errors, []);
});

test('the type box says so when the browser can\'t be reached', { timeout: 120000 }, async (t) => {
  const { port, ref } = await appWithTask(t);
  const { page } = await openPage(t, port, ref, { width: 412, height: 915 }, true, (ws) => ws.close());
  await page.locator('input[name=lbt]').fill('hello');
  await page.locator('form[data-lb-type] button[type=submit]').tap();
  await page.waitForSelector('form[data-lb-type] .warn');
  assert.match(await page.locator('form[data-lb-type] .warn').innerText(), /Couldn't reach the browser/);
  assert.equal(await page.locator('input[name=lbt]').inputValue(), 'hello', 'nothing typed is lost');
});

test('no type box on a computer, where the live view takes typing itself', { timeout: 120000 }, async (t) => {
  const { port, ref } = await appWithTask(t);
  const { page } = await openPage(t, port, ref, { width: 1280, height: 900 }, false, () => {});
  assert.equal(await page.locator('form[data-lb-type]').isVisible(), false);
});

// Pasting card details one field at a time: each Send fills its field and moves to the next, the form is
// sent only from its last field, and nothing typed is lost. The type box's connection drives a real page.
const CARD_FORM = `<!doctype html><body>
<form id="pay" novalidate onsubmit="event.preventDefault(); document.body.dataset.sent = [...this.elements].filter((e) => e.name).map((e) => e.name + '=' + e.value).join('&'); for (const i of this.querySelectorAll('input')) i.value = ''">
<label for="cn">Card number</label><input id="cn" name="cardNo">
<label for="em">Expiry month</label><input id="em" name="expiryMonth">
<label for="ey">Expiry year</label><input id="ey" name="expiryYear">
<label for="nm">Name on card</label><input id="nm" name="cardholderName">
<label for="cv">Card security code</label><input id="cv" name="cvc">
<label for="ea">Email</label><input id="ea" name="email" type="email">
<button>Continue</button></form></body>`;

test('pasting card details through the type box fills each field and sends the form only at the end', { timeout: 120000 }, async (t) => {
  const { port, ref } = await appWithTask(t);
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const site = await browser.newPage({ viewport: { width: 412, height: 915 } });
  await site.setContent(CARD_FORM);
  const cdp = await site.context().newCDPSession(site);
  const { page, errors } = await openPage(t, port, ref, { width: 412, height: 915 }, true, (ws) => {
    ws.onMessage(async (m) => {
      const { id, method, params } = JSON.parse(m);
      try { ws.send(JSON.stringify({ id, result: await cdp.send(method, params) })); } catch (e) { ws.send(JSON.stringify({ id, error: { message: e.message } })); }
    });
  });
  await site.focus('#cn');
  const box = page.locator('input[name=lbt]');
  const hint = page.locator('[data-lb-hint]');
  await box.tap();
  await until(async () => (await hint.innerText()) === 'Goes into \u201cCard number\u201d. Send then moves to \u201cExpiry month\u201d.', 5000);
  assert.equal(await box.getAttribute('placeholder'), 'Type or paste here');
  assert.equal(await box.evaluate((i) => i.enterKeyHint), 'next');
  const values = [['cn', '4444333322221111', 'em'], ['em', '12', 'ey'], ['ey', '30', 'nm'], ['nm', 'T WATTS', 'cv'], ['cv', '123', 'ea']];
  for (const [id, value, next] of values) {
    await box.fill(value);
    await page.locator('form[data-lb-type] button[type=submit]').tap();
    await until(async () => (await site.evaluate(() => document.activeElement.id)) === next, 5000);
    assert.equal(await site.inputValue(`#${id}`), value, `${id} keeps what was pasted`);
    assert.equal(await site.evaluate(() => document.body.dataset.sent || ''), '', 'not sent yet');
  }
  await until(async () => (await hint.innerText()).endsWith('Send then presses Enter.'), 5000);
  await box.fill('test@example.com');
  await page.locator('form[data-lb-type] button[type=submit]').tap();
  await until(async () => (await site.evaluate(() => document.body.dataset.sent || '')) !== '', 5000);
  assert.equal(await site.evaluate(() => document.body.dataset.sent), 'cardNo=4444333322221111&expiryMonth=12&expiryYear=30&cardholderName=T WATTS&cvc=123&email=test@example.com');
  assert.equal(await page.locator('form[data-lb-type] .warn').count(), 0);
  assert.deepEqual(errors, []);
});
