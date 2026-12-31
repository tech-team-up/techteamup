/* global document, window, self, indexedDB, caches, ServiceWorkerRegistration */
// A share sent with no signal, where the browser has no Background Sync (the Android app's web view): it goes when the
// app is next open, the Share page says so, and one the server refuses is never left on the phone in silence.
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
const LINE = '.mi-toast:has-text("What you shared wasn’t sent")';

async function until(fn, ms, what) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) if (await fn()) return;
  assert.fail(`timed out: ${what}`);
}

async function rig(t) {
  const ctx = setup();
  await setOwner(ctx.db, 'owner@example.test', PW);
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 1 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'share-kept-'));
  const files = createFiles({ db: ctx.db, dir, fetcher: null, log: quiet });
  const ask = createAsk({ db: ctx.db, adapter: ctx.adapter, baseUrl: 'https://app.test', tasks: ctx.tasks, attachments: (ids) => files.attachments(ids, 'https://app.test'), claim: files.claim, log: quiet, pollMs: 5 });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, ask, files, auth, mcpToken: 'm', urgentToken: 'u', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', timeout: 60_000 });
  t.after(async () => {
    await browser.close();
    ask.stop();
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://localhost:${server.address().port}`;
  const c = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: UA });
  await c.addInitScript(() => {
    delete ServiceWorkerRegistration.prototype.sync;
    delete window.SyncManager;
  });
  const { ref } = await ctx.tasks.create({ brand: 'SC', title: 'Van hire', brief: 'b', start: false, notify: false });
  const other = (await ctx.tasks.create({ brand: 'SC', title: 'Gate codes', brief: 'b', start: false, notify: false })).ref;
  const page = await c.newPage();
  await page.goto(`${base}/login`);
  await page.fill('input[name=email]', 'owner@example.test');
  await page.fill('input[name=password]', PW);
  await page.click("form[action='/login'] button:not([type=button])");
  await page.waitForURL(`${base}/`);
  await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 30_000 });
  await page.waitForFunction(() => caches.open('ttu-pages-v1').then((k) => k.match('/share')).then((r) => !!r), null, { timeout: 30_000 });
  // The share as the app hands it over, then sent from the Share page with no signal.
  await page.goto(`${base}/share`);
  await page.evaluate(() => self.TTUShare.put({ id: 'k1', at: Date.now(), text: 'The gate code is 4471', files: [] }));
  await page.goto(`${base}/share?k=k1`);
  await page.waitForSelector(`.share-opt[data-ref="${ref}"]`);
  await c.setOffline(true);
  await page.click(`.share-opt[data-ref="${ref}"]`);
  await page.click('.share-send');
  await page.waitForSelector('.share-send:has-text("Sends when you’re back online")');
  const said = await page.textContent('.share-note');
  await page.close();
  await c.setOffline(false);
  const open = async (at = '/') => {
    const p = await c.newPage();
    await p.goto(base + at);
    return p;
  };
  const kept = (p) => p.evaluate(() => new Promise((r) => { const q = indexedDB.open('ttu-share'); q.onsuccess = () => { const g = q.result.transaction('shares').objectStore('shares').count(); g.onsuccess = () => r(g.result); }; }));
  const got = (to) => ctx.adapter.runs.some((r) => r.sessionId === ctx.db.prepare('SELECT session_id FROM tasks WHERE ref = ?').get(to).session_id && JSON.stringify(r.input).includes('gate code is 4471'));
  const signInEnds = () => c.clearCookies();
  return { ...ctx, base, ref, other, said, open, kept, got, signInEnds };
}

test('with no Background Sync it goes when the app is next open, and the page never says it can be closed', { timeout: 120_000 }, async (t) => {
  const x = await rig(t);
  assert.match(x.said, /kept on this phone and goes to “Van hire” by itself once you’re back online and the app is open/);
  assert.doesNotMatch(x.said, /close the app/);
  assert.equal(x.got(x.ref), false);
  const p = await x.open();
  await until(() => x.got(x.ref), 15_000, 'sent when the app opens');
  await until(async () => (await x.kept(p)) === 0, 5000, 'let go once sent');
  assert.equal(await p.locator(LINE).count(), 0);
});

test('its task was deleted meanwhile: the app says so until it is opened, and it can go somewhere else', { timeout: 120_000 }, async (t) => {
  const x = await rig(t);
  x.db.prepare('UPDATE tasks SET deleted_at = ? WHERE ref = ?').run(Date.now(), x.ref);
  let p = await x.open();
  await p.waitForSelector(LINE, { timeout: 15_000 });
  assert.match(await p.textContent(LINE), /The gate code is 4471/, 'says which one');
  if (process.env.SHOTS_DIR) await p.screenshot({ path: path.join(process.env.SHOTS_DIR, 'refused.png') });
  await p.close(); // missed it
  p = await x.open('/settings');
  await p.waitForSelector(LINE, { timeout: 15_000 });
  await p.click(LINE);
  await p.waitForURL(/\/share\?k=k1$/);
  assert.match(await p.textContent('.share-note'), /It wasn’t sent: .*deleted.* Pick where it goes and tap Send again/);
  assert.equal(await p.inputValue('.share-text'), 'The gate code is 4471');
  // Opened, so no page nags about it again.
  await p.waitForTimeout(500);
  await p.goto(`${x.base}/`);
  await p.waitForTimeout(2500);
  assert.equal(await p.locator(LINE).count(), 0);
  await p.goto(`${x.base}/share?k=k1`);
  // A newer share opened over it: the page still leads back to this one.
  await p.evaluate(() => self.TTUShare.put({ id: 'k2', at: Date.now(), text: 'A newer share', files: [] }));
  await p.goto(`${x.base}/share?k=k2`);
  assert.equal(await p.textContent('.share-left'), 'Also not sent yet: The gate code is 4471');
  if (process.env.SHOTS_DIR) {
    for (const [w, scheme] of [[390, 'light'], [390, 'dark'], [1440, 'light'], [1440, 'dark']]) {
      await p.setViewportSize({ width: w, height: 844 });
      await p.evaluate(() => delete document.documentElement.dataset.theme); // follow the scheme set here
      await p.emulateMedia({ colorScheme: scheme });
      await p.screenshot({ path: path.join(process.env.SHOTS_DIR, `left-${w}-${scheme}.png`) });
    }
    await p.setViewportSize({ width: 390, height: 844 });
  }
  await p.click('.share-left');
  await p.waitForURL(/k=k1$/);
  await p.click(`.share-opt[data-ref="${x.other}"]`);
  await p.click('.share-send');
  await p.waitForURL(`${x.base}/t/${x.other}`);
  await until(() => x.got(x.other), 10_000, 'sent to the other task');
});

test('two people on one phone: a kept share waits for its own sender, and nothing kept for one shows to the other', { timeout: 120_000 }, async (t) => {
  const x = await rig(t);
  await addPerson(x.db, { email: 'sam@example.test', name: 'Sam', role: 'admin', password: PW });
  const sam = x.db.prepare("SELECT id FROM users WHERE email = 'sam@example.test'").get().id;
  // The owner's sign-in ran out before the share could go: ended before any page opens, or that page would send it as theirs.
  await x.signInEnds();
  const p = await x.open('/login');
  const signIn = async (email) => {
    await p.goto(`${x.base}/login`);
    await p.fill('input[name=email]', email);
    await p.fill('input[name=password]', PW);
    await p.click("form[action='/login'] button:not([type=button])");
    await p.waitForURL(`${x.base}/`);
  };
  const cached = () => p.evaluate(() => caches.open('ttu-pages-v1').then((c) => c.match('/share')).then((r) => (r ? r.text() : '')).then((h) => /data-me="([^"]*)"/.exec(h)?.[1] || ''));
  await signIn('sam@example.test');
  await until(async () => (await cached()) === String(sam), 10_000, "the kept Share page is Sam's");
  await p.goto(`${x.base}/`);
  await p.waitForTimeout(2500);
  assert.equal(x.got(x.ref), false, "not sent under Sam's name");
  assert.equal(await x.kept(p), 1, 'still kept');
  assert.equal(await p.locator(LINE).count(), 0, 'and Sam is not told about it');
  await p.goto(`${x.base}/share?k=k1`);
  await p.waitForSelector('text=Nothing to send here');
  assert.doesNotMatch(await p.textContent('body'), /4471/);
  await p.evaluate(() => fetch('/logout', { method: 'POST' }));
  assert.equal(await cached(), '', 'signing out takes the kept pages');
  await signIn('owner@example.test');
  await until(() => x.got(x.ref), 15_000, 'sent once its sender is back');
  // The same person out and in again: the Share page opens offline as before.
  await p.evaluate(() => fetch('/logout', { method: 'POST' }));
  await signIn('owner@example.test');
  await until(async () => !!(await cached()), 10_000, 'the Share page is kept again');
  // Signed out with the Share page open: it still goes once they are back.
  await p.evaluate(() => self.TTUShare?.put || new Promise((ok) => { const s = document.createElement('script'); s.src = '/static/shareout.js'; s.onload = ok; document.head.appendChild(s); }));
  await p.evaluate(() => self.TTUShare.put({ id: 'k3', at: Date.now(), text: 'The gate code is 4471', files: [] }));
  await p.goto(`${x.base}/share?k=k3`);
  await p.click(`.share-opt[data-ref="${x.other}"]`);
  await p.context().clearCookies();
  await p.click('.share-send');
  await p.waitForSelector('.share-note:has-text("goes when you next open TechTeamUp signed in")');
  assert.equal(x.got(x.other), false);
  await signIn('owner@example.test');
  await until(() => x.got(x.other), 15_000, 'sent after signing in again');
});
