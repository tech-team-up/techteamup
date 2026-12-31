/* global window, document, caches, indexedDB, DataTransfer */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { chromium } from 'playwright-core';
import { createAsk } from '../src/ask.js';
import { createApp } from '../src/server.js';
import { createFiles } from '../src/files.js';
import { getTask } from '../src/db.js';
import { quiet, setup } from './helpers.js';

const CHROME = '/usr/bin/google-chrome';
const PHONE = { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.6, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (Linux; Android 15; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36' };
async function until(fn, ms = 15000, what = 'condition') {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`${what}: not in time`);
}

// Android's share menu opening the app: a POST navigation to the manifest's action, multipart, with
// the fields the manifest names. Built in the page from bytes, like the real share hands them over.
function share(page, { title = '', text = '', url = '', files = [] }) {
  return page.evaluate(
    ({ title, text, url, files }) => {
      const form = document.createElement('form');
      form.method = 'post';
      form.action = '/share';
      form.enctype = 'multipart/form-data';
      for (const [k, v] of Object.entries({ title, text, url })) {
        const i = document.createElement('input');
        i.type = 'hidden';
        i.name = k;
        i.value = v;
        form.append(i);
      }
      const input = document.createElement('input');
      input.type = 'file';
      input.name = 'files';
      input.multiple = true;
      const dt = new DataTransfer();
      for (const f of files) dt.items.add(new File([Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0))], f.name, { type: f.type }));
      input.files = dt.files;
      form.append(input);
      document.body.append(form);
      form.submit();
    },
    { title, text, url, files },
  );
}

// Share to TechTeamUp from the phone's share menu, through a real Chrome with the app's own
// service worker: a screenshot + PDF + voice note to a task; a share made offline, sent with the app
// closed and then opened again; WhatsApp-style text to a new ask; and the server's own route when the
// service worker isn't there. SHOTS_DIR keeps a screenshot of each screen.
test('share menu to a task, offline and kept until sent, to a new ask, and without the service worker', { timeout: 240000, skip: !fs.existsSync(CHROME) && 'no Chrome' }, async (t) => {
  const shots = process.env.SHOTS_DIR || '';
  const shot = (page, name) => (shots ? page.screenshot({ path: path.join(shots, `${name}.png`), animations: 'disabled' }) : null);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-shareb-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const files = createFiles({ db: ctx.db, dir, fetcher: null, log: quiet });
  const ask = createAsk({ db: ctx.db, adapter: ctx.adapter, baseUrl: 'https://app.test', tasks: ctx.tasks, attachments: (ids) => files.attachments(ids, 'https://app.test'), claim: files.claim, log: quiet, pollMs: 5 });
  // The fake agent never finishes the intake: stop the ask, or its poll keeps the test process alive.
  t.after(() => ask.stop());
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, ask, files, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  // The phone's connection: a proxy that can drop everything, as a phone with no signal does.
  let up = true;
  const appPort = server.address().port;
  const proxy = http.createServer((req, res) => {
    if (!up) return req.socket.destroy();
    const fwd = http.request({ host: '127.0.0.1', port: appPort, path: req.url, method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    fwd.on('error', () => res.destroy());
    req.pipe(fwd);
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => {
    proxy.closeAllConnections();
    proxy.close();
  });
  const base = `http://127.0.0.1:${proxy.address().port}`;

  for (const title of ['October invoices', 'Banner redesign for the spring show', 'Supplier receipts for VAT', 'Harbour Coffee year end']) await ctx.tasks.create({ brand: 'SC', project: 'Content', title, brief: 'b', start: false });
  const svg = (lines) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="540" height="1170"><rect width="100%" height="100%" fill="#f4f1ea"/>${lines.map((l, i) => `<text x="40" y="${120 + i * 70}" font-size="44" font-family="sans-serif" fill="#222">${l}</text>`).join('')}</svg>`);
  const receipt = (await sharp(svg(['RECEIPT 1042', 'Makro Wembley', 'Cleaning kit  £48.20', 'VAT  £8.03', 'Total  £48.20'])).png().toBuffer()).toString('base64');
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF').toString('base64');
  const voice = Buffer.alloc(4096, 7).toString('base64');

  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ ...PHONE });
  const errors = [];
  const watch = (p) => p.on('pageerror', (e) => errors.push(e.message));
  let page = await context.newPage();
  watch(page);
  // The installed app, opened once: its service worker is in charge and has kept the share page.
  await page.goto(`${base}/`);
  await until(() => page.evaluate(() => !!navigator.serviceWorker.controller), 20000, 'service worker in control');
  await until(() => page.evaluate(() => caches.open('ttu-pages-v1').then((c) => c.match('/share')).then((r) => !!r)), 20000, 'share page kept for offline');

  // 1. A screenshot, a PDF and a voice note with a message and a link, to a task.
  await share(page, { title: 'Receipt', text: 'Can you check this against the October invoice? https://example.test/order/42', url: 'https://example.test/order/42', files: [{ name: 'Screenshot_20261201-091500.png', type: 'image/png', b64: receipt }, { name: 'Receipt 1042.pdf', type: 'application/pdf', b64: pdf }, { name: 'PTT-20261201-WA0003.opus', type: 'audio/ogg', b64: voice }] });
  await page.waitForURL(/\/share\?k=/);
  await page.waitForSelector('.share-opt[data-ref="SC-1"]');
  assert.equal(await page.inputValue('.share-text'), 'Receipt\nCan you check this against the October invoice? https://example.test/order/42');
  await until(() => page.evaluate(() => document.querySelector('.share-pic img')?.naturalWidth > 0), 5000, 'screenshot thumbnail');
  assert.deepEqual(await page.$$eval('.share-doc .sd-t > span', (els) => els.map((e) => e.textContent)), ['Receipt 1042.pdf', 'PTT-20261201-WA0003.opus']);
  assert.equal(await page.textContent('.share-send'), 'Pick a task');
  assert.ok(await page.isDisabled('.share-send'));
  // Nothing has reached the server yet: the share is on the phone until it is sent.
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM files').get().n, 0);
  await shot(page, '1-shared-412');
  await page.fill('.share-find input', 'invoic');
  await until(() => page.$$eval('.share-tasks .share-opt', (els) => els.length === 1), 5000, 'find filters the list');
  await page.click('.share-opt[data-ref="SC-1"]');
  assert.equal(await page.textContent('.share-send'), 'Send to October invoices');
  await shot(page, '2-picked-412');
  await page.click('.share-send');
  await page.waitForURL(/\/t\/SC-1$/);
  const t1 = getTask(ctx.db, 'SC-1');
  await until(() => ctx.adapter.runs.some((r) => r.sessionId === t1.session_id), 10000, 'Max gets a turn');
  const said = JSON.stringify(ctx.adapter.runs.filter((r) => r.sessionId === t1.session_id).at(-1).input);
  assert.match(said, /Can you check this against the October invoice/);
  for (const n of ['Screenshot_20261201-091500.png', 'Receipt 1042.pdf', 'PTT-20261201-WA0003.opus']) assert.match(said, new RegExp(n.replace(/[.]/g, '\\.')));
  const sent = ctx.db.prepare('SELECT id, name, task_id, sent_with FROM files ORDER BY created_at').all();
  assert.equal(sent.length, 3);
  for (const f of sent) assert.deepEqual([f.task_id, f.sent_with], [t1.id, 'message']);
  // The files open from the task, as any the owner sends.
  const img = await page.request.get(`${base}/files/${sent[0].id}`);
  assert.equal(img.status(), 200);
  assert.equal(img.headers()['content-type'], 'image/png');
  await shot(page, '3-sent-task-412');
  assert.equal(await page.evaluate(() => new Promise((r) => { const q = indexedDB.open('ttu-share'); q.onsuccess = () => { const g = q.result.transaction('shares').objectStore('shares').count(); g.onsuccess = () => r(g.result); }; })), 0, 'a sent share is not kept');

  // 2. Offline: the share still opens, says so, Send keeps it; the app is closed; it goes once online.
  up = false;
  await context.setOffline(true);
  await page.goto(`${base}/t/SC-1`).catch(() => {}); // any open page; the share menu opens the app over it
  await share(page, { text: 'Second receipt for the same order', files: [{ name: 'IMG_0042.png', type: 'image/png', b64: receipt }] });
  await page.waitForURL(/\/share\?k=/);
  await page.waitForSelector('.share-note.off:not([hidden])');
  assert.match(await page.textContent('.share-note'), /You’re offline/);
  // The list this phone last had, for picking offline.
  await page.waitForSelector('.share-opt[data-ref="SC-3"]');
  await shot(page, '4-offline-412');
  await page.click('.share-opt[data-ref="SC-3"]');
  await page.click('.share-send');
  await page.waitForSelector('.share-send:has-text("Sends when you’re back online")');
  assert.match(await page.textContent('.share-note'), /kept on this phone and goes to “Supplier receipts for VAT” by itself as soon as you’re back online/);
  await shot(page, '5-offline-waiting-412');
  const k = new URL(page.url()).searchParams.get('k');
  await page.close(); // the app is closed
  const t3 = getTask(ctx.db, 'SC-3');
  assert.equal(ctx.adapter.runs.filter((r) => r.sessionId === t3.session_id).length, 0);
  up = true;
  await context.setOffline(false);
  // Background Sync may send it now with no page open; opening the app again certainly does.
  const bySync = await until(() => ctx.adapter.runs.some((r) => r.sessionId === t3.session_id), 6000).then(() => true, () => false);
  page = await context.newPage();
  watch(page);
  await page.goto(`${base}/`);
  await until(() => ctx.adapter.runs.some((r) => r.sessionId === t3.session_id), 15000, 'the kept share sent once back online');
  t.diagnostic(`offline share sent ${bySync ? 'by Background Sync with the app closed' : 'when the app was opened again'}`);
  assert.match(JSON.stringify(ctx.adapter.runs.filter((r) => r.sessionId === t3.session_id).at(-1).input), /Second receipt for the same order[\s\S]*IMG_0042\.png/);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM message_receipts WHERE id = ?').get(`web-${k}`).n, 1, 'sent once');
  await until(() => page.evaluate(() => new Promise((r) => { const q = indexedDB.open('ttu-share'); q.onsuccess = () => { const g = q.result.transaction('shares').objectStore('shares').count(); g.onsuccess = () => r(g.result === 0); }; })), 5000, 'the sent share is let go');

  // 3. A WhatsApp message (text only) as a new ask: the inbox shows it being read, as from the Ask box.
  const runsBefore = ctx.adapter.runs.length;
  await share(page, { text: '[01/12/2026, 08:41] Priya: Jordan says the fridge van is £180 a day, can we confirm by Friday?' });
  await page.waitForURL(/\/share\?k=/);
  await page.waitForSelector('.share-new');
  await page.click('.share-new');
  assert.equal(await page.textContent('.share-send'), 'Send as a new ask');
  await shot(page, '6-new-ask-412');
  await page.click('.share-send');
  await page.waitForURL(`${base}/`);
  await page.waitForSelector('.ask-out .q');
  assert.match(await page.textContent('.ask-out .q'), /fridge van is £180 a day/);
  await until(() => ctx.adapter.runs.length > runsBefore, 10000, 'the ask reaches the intake');
  assert.match(JSON.stringify(ctx.adapter.runs.at(-1).input), /fridge van is £180 a day/);
  await shot(page, '7-ask-card-412');

  // 4. The share page in the dark theme, on a narrow phone and on a computer.
  await share(page, { text: 'A much longer message from WhatsApp that runs over several lines, to see the box grow with the words and the list still fit under it on a small phone screen.', files: [{ name: 'Screenshot_20261201-101500.png', type: 'image/png', b64: receipt }, { name: 'Quote - Fridge van hire December 2026.pdf', type: 'application/pdf', b64: pdf }] });
  await page.waitForURL(/\/share\?k=/);
  await page.waitForSelector('.share-opt[data-ref="SC-2"]');
  await page.click('.share-opt[data-ref="SC-2"]');
  await page.evaluate(() => delete document.documentElement.dataset.theme); // follow the scheme set here
  await page.emulateMedia({ colorScheme: 'dark' });
  await shot(page, '8-dark-412');
  await page.setViewportSize({ width: 360, height: 740 });
  await page.emulateMedia({ colorScheme: 'light' });
  await shot(page, '9-narrow-360');
  // Nothing on the phone pages scrolls sideways.
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no sideways scroll at 360');
  await page.close();
  const desk = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  watch(desk);
  await desk.goto(`${base}/`);
  await until(() => desk.evaluate(() => !!navigator.serviceWorker.controller), 20000, 'desktop service worker');
  await share(desk, { text: 'Forwarded from Gmail', files: [{ name: 'Invoice INV-2207.pdf', type: 'application/pdf', b64: pdf }] });
  await desk.waitForURL(/\/share\?k=/);
  await desk.waitForSelector('.share-opt[data-ref="SC-1"]');
  await shot(desk, '10-desktop-1440');

  // 5. No service worker (a first open, or a worker being replaced): the server takes the share in.
  const bare = await (await browser.newContext({ ...PHONE, serviceWorkers: 'block' })).newPage();
  watch(bare);
  await bare.goto(`${base}/`);
  await share(bare, { text: 'Gas safety certificate', files: [{ name: 'CP12 2026.pdf', type: 'application/pdf', b64: pdf }] });
  await bare.waitForURL(/\/share\?k=/); // the page moves off the POST, so a reload never shares again
  await bare.waitForSelector('.share-opt[data-ref="SC-4"]');
  assert.deepEqual(await bare.$$eval('.share-doc .sd-t > span', (els) => els.map((e) => e.textContent)), ['CP12 2026.pdf']);
  await bare.click('.share-opt[data-ref="SC-4"]');
  await bare.click('.share-send');
  await bare.waitForURL(/\/t\/SC-4$/);
  const t4 = getTask(ctx.db, 'SC-4');
  await until(() => ctx.adapter.runs.some((r) => r.sessionId === t4.session_id), 10000, 'sent without the service worker');
  assert.match(JSON.stringify(ctx.adapter.runs.filter((r) => r.sessionId === t4.session_id).at(-1).input), /Gas safety certificate[\s\S]*CP12 2026\.pdf/);
  assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM files WHERE name = 'CP12 2026.pdf' AND task_id = ?").get(t4.id).n, 1);

  assert.deepEqual(errors, []);
});
