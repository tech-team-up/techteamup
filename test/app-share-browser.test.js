/* global document, window, location */
// Android's share menu in the phone app (public/app-native.js takeShare): the shell keeps what was shared; the first
// signed-in page takes it to the Share page, words and files, and the shell's copies go. The shell is stood in for.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { createAsk } from '../src/ask.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { createFiles } from '../src/files.js';
import { quiet, setup } from './helpers.js';

const PW = 'correct horse battery staple';
const UA = 'Mozilla/5.0 (Linux; Android 16; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36 AppShell/techteamup/1.0.3 AppShellPush/3';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

async function rig(t) {
  const ctx = setup();
  await setOwner(ctx.db, 'owner@example.test', PW);
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 1 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-share-'));
  const files = createFiles({ db: ctx.db, dir, fetcher: null, log: quiet });
  const ask = createAsk({ db: ctx.db, adapter: ctx.adapter, baseUrl: 'https://app.test', tasks: ctx.tasks, attachments: (ids) => files.attachments(ids, 'https://app.test'), claim: files.claim, log: quiet, pollMs: 5 });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, ask, files, auth, mcpToken: 'm', urgentToken: 'u', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  let browser;
  t.after(async () => {
    await browser?.close();
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://localhost:${server.address().port}`;
  browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', timeout: 60_000 });
  const c = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: UA, serviceWorkers: 'block' });
  // What the phone holds: the share waiting, and its copies of the files at the shell's own path.
  // `queue` is app 1.0.4, where several can wait.
  const phone = { share: null, queue: [], done: [], files: {} };
  await c.exposeFunction('__pending', (o) => phone.share || [...phone.queue].sort((a, b) => (o?.newest ? b.at - a.at : a.at - b.at))[0] || {});
  await c.exposeFunction('__done', (id) => {
    phone.done.push(id);
    if (phone.share?.id === id) phone.share = null;
    phone.queue = phone.queue.filter((s) => s.id !== id);
  });
  await c.route('**/_capacitor_file_/**', (r) => {
    const f = phone.files[new URL(r.request().url()).pathname.replace('/_capacitor_file_', '')];
    return f ? r.fulfill({ body: f }) : r.fulfill({ status: 404, body: '' });
  });
  await c.addInitScript(() => {
    const on = {};
    const App = { addListener: async (ev, fn) => ((on[ev] ||= []).push(fn), { remove: async () => { on[ev] = on[ev].filter((f) => f !== fn); } }), minimizeApp: async () => {} };
    const ShellShare = { pending: (o) => window.__pending(o), done: ({ id }) => window.__done(id) };
    window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android', convertFileSrc: (p) => `${location.origin}/_capacitor_file_${p}`, Plugins: { App, ShellShare } };
    window.__resume = () => on.resume.forEach((f) => f({}));
  });
  const page = await c.newPage();
  const signIn = async () => {
    await page.fill('input[name=email]', 'owner@example.test');
    await page.fill('input[name=password]', PW);
    await page.click("form[action='/login'] button:not([type=button])");
  };
  const onShare = async () => {
    await page.waitForURL(/\/share\?k=/, { timeout: 15000 });
    await page.locator('.share-text').waitFor();
    await page.waitForFunction(() => document.querySelector('.share-send')?.textContent.trim());
    return { text: await page.inputValue('.share-text'), files: await page.locator('.share-files > *').count() };
  };
  return { ...ctx, base, page, phone, signIn, onShare };
}

test('a share made signed out waits, and opens on the Share page after sign-in; sent, it is a message with its files', { timeout: 120000 }, async (t) => {
  const x = await rig(t);
  const { ref } = await x.tasks.create({ brand: 'SC', title: 'Van hire', brief: 'b', start: false, notify: false });
  x.phone.files = { '/data/s/0': PNG, '/data/s/1': Buffer.from('%PDF-1.4 quote') };
  x.phone.share = { id: 's1', title: 'Quote', text: 'See https://example.com/van', files: [{ path: '/data/s/0', name: 'van.png', type: 'image/png', size: PNG.length }, { path: '/data/s/1', name: 'quote.pdf', type: 'application/pdf', size: 14 }] };
  await x.page.goto(`${x.base}/`);
  await x.page.waitForFunction(() => window.NativeBridge && document.readyState === 'complete');
  await x.page.waitForTimeout(500);
  assert.equal(new URL(x.page.url()).pathname, '/login');
  assert.deepEqual(x.phone.done, [], 'still waiting on the phone');
  await x.signIn();
  assert.deepEqual(await x.onShare(), { text: 'Quote\nSee https://example.com/van', files: 2 });
  assert.deepEqual(x.phone.done, ['s1'], "the shell's copies go once the share is kept");
  await x.page.click(`.share-opt[data-ref="${ref}"]`);
  await x.page.click('.share-send');
  await x.page.waitForURL(`${x.base}/t/${ref}`);
  const names = x.db.prepare('SELECT name FROM files ORDER BY id').all().map((f) => f.name).sort();
  assert.deepEqual(names, ['quote.pdf', 'van.png']);
});

test('shared while the app is open: taken when it comes back to the front; a file that cannot be read keeps the share', { timeout: 120000 }, async (t) => {
  const x = await rig(t);
  await x.page.goto(`${x.base}/login`);
  await x.signIn();
  await x.page.waitForURL(`${x.base}/`);
  await x.page.goto(`${x.base}/settings`);
  await x.page.waitForFunction(() => window.NativeBridge && window.__resume && document.readyState === 'complete');
  await x.page.waitForTimeout(500);
  x.phone.share = { id: 's2', title: '', text: '', files: [{ path: '/data/s/9', name: 'gone.png', type: 'image/png', size: 5 }] };
  await x.page.evaluate(() => window.__resume());
  await x.page.waitForTimeout(800);
  assert.equal(new URL(x.page.url()).pathname, '/settings');
  assert.deepEqual(x.phone.done, []);
  x.phone.share = { id: 's3', title: '', text: 'Only words', files: [] };
  await x.page.evaluate(() => window.__resume());
  assert.deepEqual(await x.onShare(), { text: 'Only words', files: 0 });
  assert.deepEqual(x.phone.done, ['s3']);
});

test('two shares made signed out: the newest opens first, and the other opens once that one is sent', { timeout: 120000 }, async (t) => {
  const x = await rig(t);
  const { ref } = await x.tasks.create({ brand: 'SC', title: 'Van hire', brief: 'b', start: false, notify: false });
  const at = Date.now() - 60000;
  x.phone.queue = [{ id: 'q1', at, title: '', text: 'First', files: [] }, { id: 'q2', at: at + 5000, title: '', text: 'Second', files: [] }];
  await x.page.goto(`${x.base}/login`);
  await x.signIn();
  assert.deepEqual(await x.onShare(), { text: 'Second', files: 0 });
  // Coming back to the front with it still unsent keeps it on screen, and the first stays on the phone.
  await x.page.waitForFunction(() => window.__resume);
  await x.page.evaluate(() => window.__resume());
  await x.page.waitForTimeout(800);
  assert.equal((await x.onShare()).text, 'Second');
  assert.deepEqual(x.phone.done, ['q2']);
  await x.page.click(`.share-opt[data-ref="${ref}"]`);
  await x.page.click('.share-send');
  await x.page.waitForFunction(() => document.querySelector('.share-text')?.value === 'First', null, { timeout: 15000 });
  assert.deepEqual(x.phone.done, ['q2', 'q1']);
  // One shared after the Share page opened is what the person wants now, so it does open.
  x.phone.queue = [{ id: 'q3', at: Date.now() + 1000, title: '', text: 'Third', files: [] }];
  await x.page.evaluate(() => window.__resume());
  await x.page.waitForFunction(() => document.querySelector('.share-text')?.value === 'Third', null, { timeout: 15000 });
});

test('a member can share too: only to tasks they may see', { timeout: 60000 }, async (t) => {
  const x = await rig(t);
  const id = await addPerson(x.db, { email: 'sam@example.test', name: 'Sam', role: 'member', password: PW });
  const mine = await x.tasks.create({ brand: 'SC', title: 'Van hire', brief: 'b', start: false, notify: false });
  await x.tasks.create({ brand: 'SC', title: 'Payroll', brief: 'b', start: false, notify: false });
  x.db.prepare('UPDATE tasks SET owner_id = ? WHERE ref = ?').run(id, mine.ref);
  const r = await fetch(`${x.base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: x.base }, body: new URLSearchParams({ email: 'sam@example.test', password: PW, next: '/' }) });
  const Cookie = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  assert.equal((await fetch(`${x.base}/share`, { headers: { Cookie } })).status, 200);
  const list = await (await fetch(`${x.base}/share/tasks`, { headers: { Cookie } })).json();
  assert.deepEqual(list.tasks.map((k) => k.title), ['Van hire']);
  const form = new FormData();
  form.set('text', 'A note');
  assert.equal((await fetch(`${x.base}/share`, { method: 'POST', headers: { Cookie, Origin: x.base }, body: form })).status, 200);
});
