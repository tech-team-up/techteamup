/* global document, window, indexedDB, MutationObserver, caches, self */
// Two people on one phone or computer: what one of them has not sent yet is theirs alone.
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
import { pageReady, quiet, setup, until } from './helpers.js';

const PW = 'correct horse battery staple';
const OWNER = 'owner@example.test';
const SAM = 'sam@example.test';

async function rig(t, { two = true, context = { viewport: { width: 390, height: 844 } } } = {}) {
  const ctx = setup();
  await setOwner(ctx.db, OWNER, PW);
  if (two) await addPerson(ctx.db, { email: SAM, name: 'Sam', role: 'admin', password: PW });
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 1 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kept-person-'));
  const files = createFiles({ db: ctx.db, dir, fetcher: null, log: quiet });
  const ask = createAsk({ db: ctx.db, adapter: ctx.adapter, baseUrl: 'https://app.test', tasks: ctx.tasks, attachments: (ids) => files.attachments(ids, 'https://app.test'), claim: files.claim, log: quiet, pollMs: 5 });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, ask, files, auth, mcpToken: 'm', urgentToken: 'u', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  let browser;
  t.after(async () => {
    await browser?.close();
    ask.stop();
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', timeout: 60_000 });
  const c = await browser.newContext({ serviceWorkers: 'block', ...context });
  const page = await c.newPage();
  const base = `http://localhost:${server.address().port}`;
  const user = (email) => ctx.db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  const go = async (at, p = page) => {
    await p.goto(base + at);
    await pageReady(p);
  };
  const signIn = async (email, p = page) => {
    await c.clearCookies();
    await p.goto(`${base}/login`);
    await p.fill('input[name=email]', email);
    await p.fill('input[name=password]', PW);
    await p.click("form[action='/login'] button:not([type=button])");
    await p.waitForURL(`${base}/`);
    await pageReady(p);
  };
  const asked = (words) => ctx.db.prepare('SELECT user_id FROM asks WHERE text LIKE ?').all(`%${words}%`).map((r) => r.user_id);
  const box = 'form.ask textarea';
  const send = async (words, p = page) => {
    await p.fill(box, words);
    await p.click('form.ask .send');
  };
  const shot = (name, p = page) => process.env.SHOTS_DIR && p.screenshot({ path: path.join(process.env.SHOTS_DIR, `${name}.png`) });
  return { ...ctx, c, page, base, go, signIn, user, asked, send, box, shot, files };
}
const cards = (p) => p.locator('.ask-out .ask-msg');

test('a request that never got through waits for the person who wrote it, and nobody else sees or sends it', { timeout: 120_000 }, async (t) => {
  for (const context of [{ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }, { viewport: { width: 1366, height: 850 } }]) {
    const x = await rig(t, { context });
    const size = context.isMobile ? 'phone' : 'computer';
    await x.signIn(OWNER);
    await x.page.route('**/ask', (r) => r.abort());
    await x.send('Pay rise for Sam');
    await x.page.locator('.ask-msg.is-failed', { hasText: 'Pay rise for Sam' }).waitFor();
    // A second one half typed, with a file.
    await x.page.fill(x.box, 'And tell nobody yet');
    await x.page.setInputFiles('form.ask input[type=file]', { name: 'salaries.txt', mimeType: 'text/plain', buffer: Buffer.from('secret') });
    await x.page.locator('form.ask .chip-file', { hasText: 'salaries.txt' }).waitFor();
    await x.page.unroute('**/ask');
    await x.shot(`owner-${size}`);
    await x.page.evaluate(() => sessionStorage.setItem('q', 'salary letter')); // the last search, which the search box opens with

    await x.signIn(SAM);
    await x.page.evaluate(() => window.dispatchEvent(new Event('online')));
    await x.page.waitForTimeout(1500);
    assert.equal(await cards(x.page).count(), 0);
    assert.equal(await x.page.inputValue(x.box), '');
    assert.equal(await x.page.locator('form.ask .chip-file').count(), 0);
    assert.doesNotMatch(await x.page.evaluate(() => document.body.innerText), /Pay rise|nobody yet|salaries/);
    assert.deepEqual(x.asked('Pay rise'), []);
    assert.equal(await x.page.evaluate(() => sessionStorage.getItem('q')), null);
    await x.shot(`sam-${size}`);
    // Sam's own draft doesn't take the owner's place.
    await x.page.fill(x.box, 'Order more tape');

    await x.signIn(OWNER);
    await until(() => x.asked('Pay rise').length === 1);
    assert.deepEqual(x.asked('Pay rise'), [x.user(OWNER).id]);
    assert.equal(await x.page.inputValue(x.box), 'And tell nobody yet');
    assert.match(await x.page.locator('form.ask .chip-file').innerText(), /salaries\.txt/);
    await x.signIn(SAM);
    assert.equal(await x.page.inputValue(x.box), 'Order more tape');
  }
});

test("a task's message box and its question box keep each person's own words", { timeout: 120_000 }, async (t) => {
  const x = await rig(t);
  const { ref } = await x.tasks.create({ brand: 'SC', title: 'Van hire', brief: 'b', start: false, notify: false });
  await x.signIn(OWNER);
  await x.go(`/t/${ref}`);
  await x.page.fill('form.composer textarea', 'The gate code is 4471');
  await x.signIn(SAM);
  await x.go(`/t/${ref}`);
  assert.equal(await x.page.inputValue('form.composer textarea'), '');
  await x.signIn(OWNER);
  await x.go(`/t/${ref}`);
  assert.equal(await x.page.inputValue('form.composer textarea'), 'The gate code is 4471');
  await x.page.fill('form.composer textarea', '');
  x.tasks.update(ref, { status: 'needs_you', needs: 'Two decisions', questions: [1, 2].map((n) => ({ question: `Question ${n}?`, options: ['Yes', 'No'] })) });
  await x.go(`/t/${ref}`);
  await x.page.locator('form.qreply textarea').waitFor({ state: 'attached' });
  await x.page.evaluate(() => {
    const b = document.querySelector('form.qreply textarea');
    b.value = 'Only if Sam leaves';
    b.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await x.signIn(SAM);
  await x.go(`/t/${ref}`);
  assert.equal(await x.page.inputValue('form.qreply textarea'), '');
  await x.signIn(OWNER);
  await x.go(`/t/${ref}`);
  assert.equal(await x.page.inputValue('form.qreply textarea'), 'Only if Sam leaves');
});

test('a page still open when somebody else signs in: a send is refused and kept, then the page is drawn for them', { timeout: 120_000 }, async (t) => {
  const x = await rig(t);
  const { ref } = await x.tasks.create({ brand: 'SC', title: 'Van hire', brief: 'b', start: false, notify: false });
  await x.signIn(OWNER);
  const [owner, sam] = [x.user(OWNER).id, x.user(SAM).id];
  const old = await x.c.newPage();
  const task = await x.c.newPage();
  // These two never hear that anything changed: only the server stands in the way.
  for (const p of [old, task]) await p.addInitScript(() => window.addEventListener('storage', (e) => e.stopImmediatePropagation(), true));
  await x.go('/', old);
  await x.go(`/t/${ref}`, task);
  await x.signIn(SAM);
  await x.send('Mine, not Sam’s', old);
  await old.locator('.ask-msg.is-failed', { hasText: 'Your words are kept here' }).waitFor();
  assert.deepEqual(x.asked('Mine, not'), []);
  const put = await old.evaluate(() => fetch('/ask/upload?name=a.txt', { method: 'PUT', body: 'x' }).then((r) => r.status));
  assert.equal(put, 409, 'nor is a file taken');
  await task.fill('form.composer textarea', 'The gate code is 4471');
  await task.click('form.composer .send');
  await task.locator('[data-part=outbox] li.failed').waitFor();
  const got = () => x.adapter.runs.filter((r) => JSON.stringify(r.input).includes('4471')).length;
  assert.equal(got(), 0);
  // The same from a page that isn't the task's own: it stays waiting, not marked as refused.
  await Promise.all([old.waitForResponse((r) => r.url().endsWith('/message') && r.status() === 409), old.evaluate(() => window.dispatchEvent(new Event('online')))]);
  await old.waitForTimeout(300);
  const unsent = await old.evaluate(() => JSON.parse(localStorage.getItem('unsent')));
  assert.deepEqual(unsent.map((u) => [u.text, u.refused ?? null]), [['The gate code is 4471', null]]);
  // Kept as the owner's through Sam's own pages.
  await x.go('/');
  await x.page.waitForTimeout(800);
  assert.equal(got(), 0);
  assert.equal(await cards(x.page).count(), 0);
  await old.close();
  await task.close();
  // One that does hear leaves for the sign-in page, then opens for whoever signs in.
  await x.signIn(OWNER);
  await until(() => x.asked('Mine, not').length === 1 && got() === 1);
  assert.deepEqual(x.asked('Mine, not'), [owner]);
  const open = await x.c.newPage();
  await x.go('/', open);
  await open.fill(x.box, 'Half a thought');
  await x.signIn(SAM);
  await open.waitForFunction((id) => document.documentElement.dataset.me === String(id), sam);
  await pageReady(open);
  assert.equal(await open.inputValue(x.box), '');
});

test("Back after somebody else signs in never brings up the last person's page or words", { timeout: 120_000 }, async (t) => {
  const x = await rig(t);
  const { ref } = await x.tasks.create({ brand: 'SC', title: 'Van hire', brief: 'b', start: false, notify: false });
  await x.signIn(OWNER);
  await x.page.fill(x.box, 'And tell nobody yet');
  await x.go(`/t/${ref}`);
  await x.page.fill('form.composer textarea', 'The gate code is 4471');
  await x.page.route('**/ask', (r) => r.abort());
  await x.signIn(SAM);
  await x.page.unroute('**/ask');
  const words = [];
  await x.page.exposeFunction('sawWords', (w) => words.push(w));
  await x.page.addInitScript(() => {
    const look = () => { for (const b of document.querySelectorAll('textarea')) if (b.value) window.sawWords(b.value); setTimeout(look, 5); };
    look();
  });
  for (let i = 0; i < 2; i++) {
    await x.page.goBack({ waitUntil: 'commit' }).catch(() => {});
    await x.page.waitForTimeout(1500);
    if (x.page.url().includes('/login')) continue;
    await pageReady(x.page);
    assert.equal(await x.page.evaluate(() => document.documentElement.dataset.me), String(x.user(SAM).id), x.page.url());
    assert.notEqual(await x.page.evaluate(() => document.documentElement.style.visibility), 'hidden');
  }
  assert.match(x.page.url(), /\/t\//, 'back on the task the owner had open');
  assert.deepEqual(words, []);
  await x.signIn(OWNER);
  assert.equal(await x.page.inputValue(x.box), 'And tell nobody yet', 'still kept for the owner');
});

test('with no connection, a page kept for the last person stays hidden and keeps its words to itself', { timeout: 120_000 }, async (t) => {
  for (const context of [{ viewport: { width: 390, height: 844 } }, { viewport: { width: 1366, height: 850 } }]) {
    const x = await rig(t, { context: { ...context, serviceWorkers: 'allow' } });
    const { ref } = await x.tasks.create({ brand: 'SC', title: 'Van hire', brief: 'b', start: false, notify: false });
    await x.signIn(OWNER);
    await x.page.evaluate(() => navigator.serviceWorker.ready.then(() => navigator.serviceWorker.controller || new Promise((ok) => navigator.serviceWorker.addEventListener('controllerchange', ok, { once: true }))));
    await x.go(`/t/${ref}`);
    await x.page.fill('form.composer textarea', 'The gate code is 4471');
    const at = `${x.base}/t/${ref}`;
    const cached = (u) => x.page.evaluate((k) => caches.open('ttu-pages-v1').then((c) => c.match(k)).then((r) => (r ? r.text() : '')), u);
    await until(async () => (await cached(at)).includes('Van hire'));
    const page = await cached(at);
    await x.signIn(SAM);
    await until(async () => (await cached('/')).includes(`data-me="${x.user(SAM).id}"`));
    // As when the clearing out hadn't finished.
    await x.page.evaluate(([k, h]) => caches.open('ttu-pages-v1').then((c) => c.put(k, new Response(h, { headers: { 'content-type': 'text/html' } }))), [at, page]);
    // The kept page says its person has just signed in: this recording would look like theirs.
    await x.page.evaluate((when) => new Promise((ok) => {
      const q = indexedDB.open('ttu-voice-notes', 1);
      q.onupgradeneeded = () => q.result.createObjectStore('notes');
      q.onsuccess = () => {
        const tx = q.result.transaction('notes', 'readwrite');
        tx.objectStore('notes').put({ blob: new Blob(['x']), name: 'voice-note-1.webm', type: 'audio/webm', voice: 2 }, `draft:${when[1]}:voice:${when[0]}-abc`);
        tx.oncomplete = () => (q.result.close(), ok());
      };
    }), [Date.now() + 60_000, ref]);
    await x.c.setOffline(true);
    await x.page.goto(at);
    await x.page.locator('.kept-off').waitFor();
    await x.page.waitForTimeout(500);
    assert.deepEqual(await x.page.evaluate(() => new Promise((ok) => {
      const q = indexedDB.open('ttu-voice-notes', 1);
      q.onsuccess = () => {
        const g = q.result.transaction('notes').objectStore('notes').getAllKeys();
        g.onsuccess = () => (q.result.close(), ok(g.result.filter((k) => k.includes('nobody'))));
      };
    })), []);
    assert.match(await x.page.locator('.kept-off').innerText(), /You’re offline/);
    assert.equal(await x.page.locator('h1', { hasText: 'Van hire' }).first().isVisible(), false);
    assert.equal(await x.page.inputValue('form.composer textarea'), '');
    await x.shot(`kept-off-${context.viewport.width}`);
    // Sam's own opens, and is still Sam's.
    await x.page.goto(`${x.base}/`);
    await pageReady(x.page);
    assert.equal(await x.page.evaluate(() => document.documentElement.dataset.me), String(x.user(SAM).id));
    assert.equal(await x.page.locator('.kept-off').count(), 0);
    await x.c.setOffline(false);
    await x.c.close();
  }
});

test('an answer on its way when somebody else signs in is back in its box for its writer', { timeout: 120_000 }, async (t) => {
  const x = await rig(t);
  const { ref } = await x.tasks.create({ brand: 'SC', title: 'Van hire', brief: 'b', start: false, notify: false });
  x.tasks.update(ref, { status: 'needs_you', needs: 'Two decisions', questions: [1, 2].map((n) => ({ question: `Question ${n}?`, options: ['Yes', 'No'] })) });
  await x.signIn(OWNER);
  const tab = await x.c.newPage();
  await x.go(`/t/${ref}`, tab);
  await tab.route('**/message', () => {}); // no answer comes
  await tab.evaluate(() => {
    const f = document.querySelector('form.qreply');
    const b = f.querySelector('textarea');
    b.value = 'Only if Sam leaves';
    b.dispatchEvent(new Event('input', { bubbles: true }));
    f.requestSubmit();
  });
  await tab.locator('form.qreply.sending').waitFor({ state: 'attached' });
  assert.equal(await tab.inputValue('form.qreply textarea'), '');
  // Kept while it is on its way, not only once it is refused: a page that closes may never hear that.
  assert.equal(await tab.evaluate(([r, id]) => localStorage.getItem(`qdraft:${r}@${id}`), [ref, x.user(OWNER).id]), 'Only if Sam leaves');
  await x.signIn(SAM);
  await tab.waitForFunction((id) => document.documentElement.dataset.me === String(id), x.user(SAM).id);
  await pageReady(tab);
  assert.equal(await tab.inputValue('form.qreply textarea'), '');
  await tab.close();
  await x.signIn(OWNER);
  await x.go(`/t/${ref}`);
  assert.equal(await x.page.inputValue('form.qreply textarea'), 'Only if Sam leaves');
  // And once it has gone it isn't there any more.
  await x.page.evaluate(() => document.querySelector('form.qreply').requestSubmit());
  await until(() => x.page.evaluate((r) => !Object.keys(localStorage).some((k) => k.startsWith(`qdraft:${r}@`)), ref));
  await x.go(`/t/${ref}`);
  assert.equal(await x.page.inputValue('form.qreply textarea'), '');
});

test('a share whose page never opened is not offered to the next person', { timeout: 120_000 }, async (t) => {
  const x = await rig(t);
  const share = (at, text) => x.page.evaluate(([when, words]) => import(new URL('shareout.js', document.querySelector('script[type=module][src*="/app.js"]').src).href).then(() => {
    const id = self.TTUShare.newId();
    return self.TTUShare.put({ id, at: when, text: words, files: [] }).then(() => id);
  }), [at, text]);
  await x.signIn(OWNER);
  await share(Date.now(), 'Photo of the payslip');
  await x.go(`/share?k=${await share(Date.now() + 1, 'Something else')}`);
  await x.page.locator('.share-left', { hasText: 'payslip' }).waitFor(); // still theirs while they are signed in
  await x.signIn(SAM);
  await x.go(`/share?k=${await share(Date.now(), 'From Sam')}`);
  await x.page.locator('.share-text').waitFor();
  await x.page.waitForTimeout(700);
  assert.equal(await x.page.locator('.share-left').count(), 0);
});

test("a share is its sender's from the moment the phone hands it over, whoever opens its page", { timeout: 120_000 }, async (t) => {
  const x = await rig(t, { context: { viewport: { width: 390, height: 844 }, serviceWorkers: 'allow' } });
  await x.signIn(OWNER);
  const ready = (email) => until(() => x.page.evaluate((id) => caches.open('ttu-pages-v1').then((c) => c.match('/share')).then((r) => (r ? r.text() : '')).then((h) => !!navigator.serviceWorker.controller && h.includes(`data-me="${id}"`)), x.user(email).id), 20_000);
  await ready(OWNER);
  // Handed over as the share menu does, and its page never opens.
  const share = (words) => x.page.evaluate((w) => {
    const f = new FormData();
    f.set('text', w);
    return fetch('/share', { method: 'POST', body: f, redirect: 'manual' }).then(() => import(new URL('shareout.js', document.querySelector('script[type=module][src*="/app.js"]').src).href)).then(() => self.TTUShare.all()).then((l) => l.find((r) => r.text === w).id);
  }, words);
  const id = await share('Photo of the payslip');
  await x.signIn(SAM);
  await x.go(`/share?k=${id}`);
  await x.page.getByText('Nothing to send here').waitFor();
  assert.doesNotMatch(await x.page.evaluate(() => document.body.innerText), /payslip/);
  await x.signIn(OWNER);
  await x.go(`/share?k=${id}`);
  await x.page.waitForFunction(() => document.querySelector('.share-text')?.value === 'Photo of the payslip');
  // Made while nobody was signed in: theirs who signs in on the way to it.
  await x.page.evaluate(() => caches.delete('ttu-pages-v1'));
  const out = await share('Shared signed out');
  await x.signIn(SAM);
  await x.go(`/share?k=${out}`);
  await x.page.waitForFunction(() => document.querySelector('.share-text')?.value === 'Shared signed out');
});

test('what is typed while an answer is on its way stays when that answer is refused', { timeout: 120_000 }, async (t) => {
  const x = await rig(t);
  const { ref } = await x.tasks.create({ brand: 'SC', title: 'Van hire', brief: 'b', start: false, notify: false });
  x.tasks.update(ref, { status: 'needs_you', needs: 'Two decisions', questions: [1, 2].map((n) => ({ question: `Question ${n}?`, options: ['Yes', 'No'] })) });
  await x.signIn(OWNER);
  for (const status of [500, 409]) {
    await x.go(`/t/${ref}`);
    const held = [];
    await x.page.route('**/message', (r) => void held.push(r));
    const type = (w, go) => x.page.evaluate(([words, send]) => {
      const f = document.querySelector('form.qreply');
      f.querySelector('textarea').value = words;
      f.querySelector('textarea').dispatchEvent(new Event('input', { bubbles: true }));
      if (send) f.requestSubmit();
    }, [w, go]);
    await type('The first part', true);
    await until(() => held.length);
    await type('and the second', false);
    await held[0].fulfill({ status, contentType: 'application/json', body: '{"error":"No."}' });
    await x.page.waitForFunction(() => document.querySelector('form.qreply textarea').value === 'The first part\n\nand the second');
    await x.page.unroute('**/message');
    await x.go(`/t/${ref}`);
    assert.equal(await x.page.inputValue('form.qreply textarea'), 'The first part\n\nand the second', `kept after ${status}`);
    await type('', false);
  }
});

test('words typed before the page is ready stay in the box', { timeout: 120_000 }, async (t) => {
  const x = await rig(t);
  await x.signIn(OWNER);
  await x.page.addInitScript(() => new MutationObserver((_, o) => {
    const b = document.querySelector('form.ask textarea');
    if (!b) return;
    o.disconnect();
    b.value = 'Typed at once';
  }).observe(document, { childList: true, subtree: true }));
  await x.go('/');
  assert.equal(await x.page.inputValue(x.box), 'Typed at once');
});

test('after signing out, Back and the other tabs come to the sign-in page', { timeout: 120_000 }, async (t) => {
  const x = await rig(t, { context: { viewport: { width: 1366, height: 850 } } });
  await x.signIn(OWNER);
  await x.page.fill(x.box, 'And tell nobody yet');
  const tab = await x.c.newPage();
  await x.go('/', tab);
  await x.page.evaluate(() => document.querySelector('form[action="/logout"]').requestSubmit());
  await x.page.waitForURL(/\/login/);
  await tab.waitForURL(/\/login/);
  await x.page.goBack({ waitUntil: 'commit' }).catch(() => {});
  await x.page.waitForURL(/\/login/);
  await x.page.waitForTimeout(500);
  assert.match(x.page.url(), /\/login/);
  await x.signIn(OWNER);
  assert.equal(await x.page.inputValue(x.box), 'And tell nobody yet');
});

test('a recording refused because somebody else had signed in stays kept and is back in the box for its sender', { timeout: 120_000 }, async (t) => {
  const x = await rig(t);
  await x.signIn(OWNER);
  await x.page.evaluate((id) => new Promise((ok) => {
    const q = indexedDB.open('ttu-voice-notes', 1);
    q.onupgradeneeded = () => q.result.createObjectStore('notes');
    q.onsuccess = () => {
      const tx = q.result.transaction('notes', 'readwrite');
      tx.objectStore('notes').put({ blob: new Blob(['x']), name: 'voice-note-1.webm', type: 'audio/webm', voice: 2 }, `draft:ask@${id}:voice:${Date.now()}-abc`);
      tx.oncomplete = () => (q.result.close(), ok());
    };
  }), x.user(OWNER).id);
  await x.page.route('**/ask/upload**', (r) => r.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'Someone else is signed in on this device.', otherPerson: true }) }));
  await x.go('/');
  await x.page.locator('.ask-msg', { hasText: 'Someone else is signed in' }).waitFor();
  await x.page.unroute('**/ask/upload**');
  await x.signIn(SAM);
  await x.page.waitForTimeout(800);
  assert.equal(await x.page.locator('form.ask .chip-voice').count(), 0);
  await x.signIn(OWNER);
  await x.page.locator('form.ask .chip-voice').waitFor();
});

// As the versions before this one left them: one list and one draft for the whole browser.
const plant = (p, now) => p.evaluate(async (at) => {
  for (const k of Object.keys(localStorage)) if (/^(asks|draft)|^here$/.test(k)) localStorage.removeItem(k);
  const card = (n, started) => ({ id: `card-number-${n}-0000`, text: `Old card ${n}`, label: '', started, state: 'failed', error: '', fileIds: [], files: [] });
  localStorage.setItem('asks', JSON.stringify([card('before', at - 3600_000), card('since', at)]));
  localStorage.setItem('draft:ask', 'Old half sentence');
  await new Promise((ok) => {
    const q = indexedDB.open('ttu-voice-notes', 1);
    q.onupgradeneeded = () => q.result.createObjectStore('notes');
    q.onsuccess = () => {
      const tx = q.result.transaction('notes', 'readwrite');
      for (const [n, when] of [['before', at - 3600_000], ['since', at]]) tx.objectStore('notes').put({ blob: new Blob(['x']), name: `voice-note-${n}.webm`, type: 'audio/webm', voice: 2 }, `draft:ask:voice:${when}-abc`);
      tx.oncomplete = () => (q.result.close(), ok());
    };
  });
}, now);

test('an old recording known to be theirs stays theirs when it is refused', { timeout: 120_000 }, async (t) => {
  const x = await rig(t);
  await x.signIn(OWNER);
  await plant(x.page, Date.now() + 500);
  await x.page.route('**/ask/upload**', (r) => r.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'Someone else is signed in on this device.', otherPerson: true }) }));
  await x.go('/');
  await x.page.locator('.ask-msg', { hasText: 'Someone else is signed in' }).waitFor();
  await x.page.unroute('**/ask/upload**');
  await x.signIn(SAM);
  await x.page.waitForTimeout(800);
  assert.equal(await x.page.locator('form.ask .chip-voice').count(), 0);
  await x.signIn(OWNER);
  await x.page.locator('form.ask .chip-voice').waitFor();
  assert.equal(await x.page.locator('form.ask .chip-voice').count(), 1);
});

test('cards kept with no person on them: shown only to somebody who was signed in when they were written', { timeout: 120_000 }, async (t) => {
  const x = await rig(t);
  await x.signIn(OWNER);
  await plant(x.page, Date.now() + 500);
  await x.go('/');
  await until(() => x.asked('Old card since').length === 1);
  assert.deepEqual(x.asked('Old card since'), [x.user(OWNER).id], 'sent for the person still signed in');
  assert.doesNotMatch(await x.page.evaluate(() => document.body.innerText), /Old card before|Old half sentence/);
  assert.equal(await x.page.inputValue(x.box), '');
  await x.page.locator('.mi-toast', { hasText: 'A half-typed message from before the last update' }).waitFor();
  await x.page.locator('form.ask .chip-voice').waitFor();
  assert.equal(await x.page.locator('form.ask .chip-voice').count(), 1, 'the recording made since they signed in');
  await x.shot('old-draft-line');
  await x.go('/');
  await x.page.waitForTimeout(500);
  assert.equal(await x.page.locator('.mi-toast').count(), 0, 'said once');
  // Whoever signs in after is shown none of it.
  await plant(x.page, Date.now() - 2000);
  await x.signIn(SAM);
  await x.page.waitForTimeout(1000);
  assert.equal(await cards(x.page).count(), 0);
  assert.equal(await x.page.locator('form.ask .chip-file').count(), 0);
  assert.deepEqual(x.asked('Old card before'), []);
  assert.equal(x.asked('Old card since').length, 1);
});

test('with one account everything kept before is theirs: cards, draft and recordings carry on', { timeout: 120_000 }, async (t) => {
  const x = await rig(t, { two: false });
  await x.signIn(OWNER);
  await plant(x.page, Date.now());
  await x.go('/');
  await until(() => x.asked('Old card').length === 2);
  assert.equal(await x.page.inputValue(x.box), 'Old half sentence');
  await until(async () => (await x.page.locator('form.ask .chip-voice').count()) === 2);
  assert.equal(await x.page.locator('.mi-toast').count(), 0);
});

test('a recording being moved when its page closes can still be read, whatever the moment', { timeout: 240_000 }, async (t) => {
  const x = await rig(t);
  await x.signIn(OWNER);
  const chip = x.page.locator('form.ask .chip-voice');
  for (let n = 0; n < 36; n++) {
    // Written into a page still opening, which then closes as it takes it: what two tabs did across an update.
    await x.page.goto(`${x.base}/`, { waitUntil: 'commit' });
    await new Promise((ok) => setTimeout(ok, 52 + (n % 18) * 4));
    await plant(x.page, Date.now() + 500);
    await x.go('/');
    await chip.first().waitFor({ timeout: 8000 }).catch(() => assert.fail(`gone on turn ${n + 1}`));
  }
});

test('one recording the browser can’t read holds up neither the others nor a new one', { timeout: 120_000 }, async (t) => {
  const x = await rig(t);
  await x.signIn(OWNER);
  await x.page.evaluate((me) => new Promise((ok) => {
    const q = indexedDB.open('ttu-voice-notes', 1);
    q.onupgradeneeded = () => q.result.createObjectStore('notes');
    q.onsuccess = () => {
      const tx = q.result.transaction('notes', 'readwrite');
      for (const k of ['1-lost', '2-good']) tx.objectStore('notes').put({ blob: new Blob(['x']), name: `voice-note-${k}.webm`, type: 'audio/webm', voice: 2 }, `draft:ask@${me}:voice:${k}`);
      tx.oncomplete = () => (q.result.close(), ok());
    };
  }), x.user(OWNER).id);
  // As Chrome answers for one it lost: not at all, with its transaction left open.
  await x.page.addInitScript(() => {
    const P = window.IDBObjectStore.prototype;
    const stuck = (st) => {
      const spin = () => { st.count().onsuccess = spin; };
      spin();
      return {};
    };
    const { get, getAll } = P;
    P.get = function (k) { return String(k).endsWith('1-lost') ? stuck(this) : get.call(this, k); };
    P.getAll = function (...a) { return this.name === 'notes' ? stuck(this) : getAll.apply(this, a); };
  });
  await x.go('/');
  const chip = x.page.locator('form.ask .chip-voice');
  await chip.first().waitFor({ timeout: 15_000 });
  assert.equal(await chip.count(), 1, 'the good one is back in the box');
  const kept = await x.page.evaluate(() => Promise.race([new Promise((ok) => setTimeout(() => ok('held up'), 8000)), new Promise((ok) => {
    const q = indexedDB.open('ttu-voice-notes', 1);
    q.onsuccess = () => {
      const tx = q.result.transaction('notes', 'readwrite');
      tx.objectStore('notes').put({ blob: new Blob(['y']) }, 'draft:other:voice:3-new');
      tx.oncomplete = () => (q.result.close(), ok('kept'));
    };
  })]));
  assert.equal(kept, 'kept', 'a new one can be kept');
});
