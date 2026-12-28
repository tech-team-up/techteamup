/* global document, getComputedStyle, Notification, PushManager */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { chromium } from 'playwright-core';
import { createFiles, localFetcher } from '../src/files.js';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { pageReady, quiet, setup } from './helpers.js';

// A phone whose connection drops as a page opens loses everything the page asked for at that moment. What the
// page asks for only once must be asked again when the connection is back: a file's size, its picture, the
// notifications button, an ask waiting to be sent, the hold. Each used to stay wrong until the next page load.
test('what a page asks for once is asked again after the connection drops', { timeout: 120000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-drop-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const img = path.join(root, 'shot.png');
  const doc = path.join(root, 'notes.docx');
  const gone = path.join(root, 'gone.docx');
  const bad = path.join(root, 'bad.png');
  await sharp({ create: { width: 800, height: 600, channels: 3, background: { r: 7, g: 178, b: 208 } } }).png().toFile(img);
  fs.writeFileSync(doc, Buffer.alloc(300 * 1024, 1));
  fs.writeFileSync(gone, 'soon gone');
  fs.writeFileSync(bad, 'not a picture');
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const files = createFiles({ db: ctx.db, dir: path.join(root, 'cache'), fetcher: localFetcher({ roots: [root] }), log: quiet });
  const waiting = { id: 7, status: 'pending', text: 'Send this at nine', when: 'Tomorrow 09:00', at: '2030-01-01T09:00', files: [] };
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, files, later: { asks: () => [waiting], forTask: () => [] }, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  await ctx.tasks.create({ brand: 'SC', project: 'Content', title: 'Social post', brief: 'b', start: false });
  ctx.adapter.messagesBySession[getTask(ctx.db, 'SC-1').session_id] = [
    { role: 'user', content: 'Make the files' },
    { role: 'assistant', content: `Here they are:\nMEDIA:${img}\nMEDIA:${doc}\nMEDIA:${gone}\nMEDIA:${bad}` },
  ];

  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 448, height: 907 } });
  await context.addInitScript(() => {
    Object.defineProperty(Notification, 'permission', { get: () => 'default' });
    PushManager.prototype.getSubscription = async () => null;
  });
  // While the connection is down every one of these gets no answer at all.
  let down = true;
  const lost = [];
  const cut = (glob, up) => context.route(glob, (route) => {
    if (!down || route.request().method() !== 'GET') return up ? up(route) : route.continue();
    lost.push(new URL(route.request().url()).pathname.replace(/\/files\/[a-z0-9]{6,}/, '/files/:id'));
    return route.abort('connectionfailed');
  });
  await cut('**/files/meta*');
  await cut('**/files/*/thumb');
  await cut('**/push/open');
  await cut('**/later');
  await cut('**/api/hold');
  await cut('**/push/key', (r) => r.fulfill({ json: { key: 'AAAA' } }));
  const lostOnce = async (what) => { for (let i = 0; i < 200 && !lost.includes(what); i++) await new Promise((r) => setTimeout(r, 25)); assert.ok(lost.includes(what), `${what} was lost with the connection`); };

  const page = await context.newPage();
  await page.goto(`${base}/t/SC-1`);
  await pageReady(page);
  await lostOnce('/files/meta');
  await lostOnce('/files/:id/thumb');
  const tile = (name) => page.locator(`[data-fid][data-name="${name}"], [data-fid]:has(.fname:text-is("${name}"))`).first();
  fs.rmSync(gone);
  const asked = lost.length;
  await page.waitForTimeout(3000);
  assert.ok(lost.length - asked <= 12, `asked again without hammering (${lost.length - asked} requests in 3s)`);
  assert.equal(await tile('shot.png').count(), 1, 'a picture lost with the connection keeps its place');
  down = false;
  await page.waitForFunction(() => [...document.querySelectorAll('[data-size]')].some((s) => /300 KB/.test(s.textContent)), null, { timeout: 20000 });
  await page.waitForFunction(() => [...document.querySelectorAll('[data-fid] img')].some((i) => i.naturalWidth > 0 && getComputedStyle(i).visibility === 'visible'), null, { timeout: 20000 });
  await page.waitForFunction(() => !/gone\.docx/.test(document.querySelector('[data-task-root]').innerText), null, { timeout: 20000 });
  await page.waitForFunction(() => !document.querySelector('[data-fid][data-name="bad.png"]'), null, { timeout: 20000 });

  // A live update draws the tiles again from the server, which doesn't send the sizes: they stay.
  const redrawn = page.waitForResponse((x) => /\/t\/SC-1\/partial/.test(x.url()), { timeout: 20000 });
  ctx.adapter.messagesBySession[getTask(ctx.db, 'SC-1').session_id].push({ role: 'user', content: 'One more thing' }, { role: 'assistant', content: 'Noted, all done.' });
  await ctx.tasks.update('SC-1', { summary: 'Files made' });
  await redrawn;
  await page.getByText('Noted, all done.').waitFor({ timeout: 20000 });
  assert.match(await page.locator('[data-size]').first().textContent(), /300 KB/, 'a size stays through a live update');

  // The task list: the notifications button, the ask waiting to be sent, and a hold set from another device.
  down = true;
  lost.length = 0;
  const home = await context.newPage();
  await home.goto(`${base}/`);
  await pageReady(home);
  await lostOnce('/push/key');
  await lostOnce('/later');
  await home.waitForTimeout(500); // the live updates are connected
  // This app has no sign-in, so the strip a signed-in page carries is put there.
  await home.evaluate(() => document.querySelector(".app, main, body").insertAdjacentHTML("afterbegin", "<div class=\"hold-strip\" data-hold-part=\"strip\" hidden></div>"));
  const r = await fetch(`${base}/hold`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', Origin: base }, body: '{"hold":"on"}' });
  assert.equal(r.status, 200);
  await lostOnce('/api/hold');
  assert.ok(await home.locator('.push-cta').isHidden());
  down = false;
  await home.locator('.push-cta').waitFor({ state: 'visible', timeout: 20000 });
  await home.getByText('Send this at nine').first().waitFor({ state: 'visible', timeout: 20000 });
  await home.waitForFunction(() => { const s = document.querySelector('.hold-strip'); return s && !s.hidden && /on hold/.test(s.textContent); }, null, { timeout: 20000 });
});
