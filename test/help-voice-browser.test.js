/* global document, innerWidth */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { createFiles } from '../src/files.js';
import { createHelp } from '../src/help.js';
import { createApp } from '../src/server.js';
import { createTranscriber } from '../src/transcribe.js';
import { pageReady, quiet, setup, until } from './helpers.js';

// A voice note in Help & feedback: Send takes it along, or nothing goes and the panel says why. One taken off with
// Remove never comes back. Real Chrome with its pretend microphone, and a real upload to the app.
const PW = 'correct horse battery staple';
const SAID = 'The spoken part';
async function rig(t) {
  const { db, tasks, adapter } = setup();
  await setOwner(db, 'owner@example.test', PW);
  await addPerson(db, { email: 'staff@example.test', name: 'staff', role: 'member', password: PW });
  const typist = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ text: SAID })));
  });
  await new Promise((r) => typist.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-help-voice-'));
  const files = createFiles({ db, dir, transcriber: createTranscriber({ db, url: `http://127.0.0.1:${typist.address().port}`, token: 'x', log: quiet }), log: quiet });
  const help = createHelp({ db, files, adapter, version: '1', keepPrivate: true, log: quiet, pollMs: 20, fetchImpl: async () => new Response('{}', { status: 500 }) });
  const app = createApp({ db, tasks, adapter, files, help, voiceTyped: () => true, auth: createAuth({ db, log: quiet, delayMs: 1 }), mcpToken: 'k', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', timeout: 30_000, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
  t.after(async () => {
    await browser.close();
    tasks.stop();
    for (const s of [server, typist]) {
      s.closeAllConnections();
      s.close();
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { Origin: base }, body: new URLSearchParams({ email: 'staff@example.test', password: PW, next: '/' }) });
  const [name, value] = login.headers.get('set-cookie').split(';')[0].split('=');
  const uploads = () => db.prepare("SELECT COUNT(*) n FROM files WHERE source = 'upload'").get().n;
  const reports = () => db.prepare('SELECT words, status FROM help_reports ORDER BY id').all();
  const open = async (opts) => {
    const cx = await browser.newContext({ serviceWorkers: 'block', ...opts });
    await cx.addCookies([{ name, value, url: base }]);
    const page = await cx.newPage();
    const broke = [];
    page.on('pageerror', (e) => broke.push(e.message));
    await page.clock.install();
    await page.goto(`${base}/`);
    await pageReady(page);
    await page.locator('.help-tab').click();
    const line = page.locator('.help-voice span');
    const p = {
      page, broke, line,
      error: page.locator('.help-err'),
      mic: page.locator('.help-mic'),
      sendBtn: page.locator('[data-help-send]'),
      words: (w) => page.fill('.help-dlg textarea', w),
      send: () => page.click('[data-help-send]'),
      remove: () => page.click('[data-voice-remove]'),
      talk: async () => {
        await page.click('.help-mic');
        await line.filter({ hasText: 'Recording 0:01' }).waitFor();
      },
      // Each upload from now on waits here until it is let go: on to the app, refused, or dropped.
      hold: async () => {
        const held = [];
        await page.route('**/ask/upload*', (r) => void held.push(r));
        return { held, next: async () => (await until(() => held.length), held.shift()), off: () => page.unroute('**/ask/upload*') };
      },
      // The report just sent: its words, once it is in. The form is then fresh.
      gone: async () => {
        await page.getByText('Thanks, support has it.').waitFor();
        const last = reports().at(-1);
        await page.click('[data-help-again]');
        assert.equal(await page.locator('.help-voice').isVisible(), false, 'no note carried into the next report');
        db.prepare('UPDATE help_reports SET created_at = 1').run(); // ten an hour is the limit
        return last;
      },
      shot: async (what) => process.env.SHOTS_DIR && page.screenshot({ path: path.join(process.env.SHOTS_DIR, `${what}-${opts.viewport.width}.png`) }),
    };
    return p;
  };
  return { db, help, open, uploads, reports };
}
const SIZES = [
  { viewport: { width: 1440, height: 900 } },
  { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
];

test('Send while the note is still being saved waits for it, and both parts go', { timeout: 120_000 }, async (t) => {
  const { open, uploads, reports } = await rig(t);
  for (const size of SIZES) for (const typed of ['Typed part', '']) {
    const { page, broke, line, mic, sendBtn, words, send, talk, hold, gone, shot } = await open(size);
    await words(typed);
    await talk();
    const up = await hold();
    await mic.click(); // stopped: saving now
    const r = await up.next();
    assert.ok(r.request().headers()['x-for-person'], 'the note says whose it is, so it never goes under anyone else');
    const before = reports().length;
    await send();
    assert.equal(await line.textContent(), 'Saving the voice note…');
    assert.ok(await sendBtn.isDisabled());
    await page.waitForTimeout(400);
    assert.equal(reports().length, before, 'nothing goes before the note is saved');
    await shot('saving');
    await r.continue();
    assert.equal((await gone()).words, [SAID, typed].filter(Boolean).join('\n\n'));
    // Send pressed while still talking: stopped, saved and sent in one go.
    await words(typed);
    await up.off();
    await talk();
    await send();
    assert.equal((await gone()).words, [SAID, typed].filter(Boolean).join('\n\n'));
    assert.equal(uploads(), 0, 'the recordings are not kept');
    assert.deepEqual(broke, []);
    await page.context().close();
  }
});

test('a note that can\'t be saved stops the report, stays, and goes with the next Send', { timeout: 120_000 }, async (t) => {
  const { open, reports } = await rig(t);
  for (const size of SIZES) for (const typed of ['Typed part', '']) {
    const { page, broke, line, error, mic, words, send, talk, hold, gone, shot } = await open(size);
    const before = reports().length;
    await words(typed);
    await talk();
    const up = await hold();
    await mic.click();
    await (await up.next()).fulfill({ status: 507, contentType: 'application/json', body: '{"error":"There is no room left for files."}' });
    await error.filter({ hasText: 'There is no room left for files.' }).waitFor();
    assert.match(await line.textContent(), /^Voice note 0:0\d, not saved yet$/);
    await shot('not-saved');
    // Send tries the note again. Refused once more, dropped, or stalled for good: nothing goes, and it says so.
    await send();
    await (await up.next()).abort();
    await error.filter({ hasText: 'The connection dropped. Nothing has been sent.' }).waitFor();
    await send();
    await up.next(); // never answered
    await page.clock.fastForward(31_000);
    await error.filter({ hasText: 'The connection stalled. Nothing has been sent.' }).waitFor();
    assert.ok(await page.locator('[data-help-send]').isEnabled());
    assert.equal(reports().length, before);
    assert.ok(await page.evaluate(() => document.querySelector('.help-dlg').scrollWidth <= innerWidth));
    await up.off();
    await send();
    assert.equal((await gone()).words, [SAID, typed].filter(Boolean).join('\n\n'));
    assert.deepEqual(broke, []);
    await page.context().close();
  }
});

test('a note taken off while it is being saved never comes back and never goes', { timeout: 120_000 }, async (t) => {
  const { open, uploads, reports } = await rig(t);
  for (const size of SIZES) {
    const { page, broke, error, mic, sendBtn, words, send, remove, talk, hold, gone } = await open(size);
    const noteGone = async () => {
      await page.waitForTimeout(300);
      assert.equal(await page.locator('.help-voice').isVisible(), false);
      await until(() => uploads() === 0); // what reached the server is deleted there too
    };
    // Removed, then the upload comes through.
    await words('Typed part');
    await talk();
    const up = await hold();
    await mic.click();
    let r = await up.next();
    await remove();
    await r.continue();
    await noteGone();
    await send();
    assert.equal((await gone()).words, 'Typed part');
    // Send pressed first, then removed: the wait ends at once, and they press Send again for the words alone.
    await words('Typed part');
    await talk();
    await mic.click();
    r = await up.next();
    await send();
    const before = reports().length;
    await remove();
    await error.filter({ hasText: 'The voice note was removed. Press Send to send your words without it.' }).waitFor();
    assert.ok(await sendBtn.isEnabled());
    await r.continue();
    await noteGone();
    assert.equal(reports().length, before);
    await send();
    assert.equal((await gone()).words, 'Typed part');
    // The same with nothing typed: there is nothing left to send.
    await talk();
    await mic.click();
    r = await up.next();
    await send();
    await remove();
    await error.filter({ hasText: 'Tell us a little more first.' }).waitFor();
    await r.continue();
    await noteGone();
    // Removed after it failed, and removed while still talking: neither leaves anything behind.
    await words('Typed part');
    await talk();
    await mic.click();
    await (await up.next()).abort();
    await error.waitFor();
    await remove();
    assert.equal(await error.isVisible(), false);
    await up.off();
    await talk();
    await remove();
    await noteGone();
    assert.ok(await mic.isVisible());
    await send();
    assert.equal((await gone()).words, 'Typed part');
    assert.deepEqual(broke, []);
    await page.context().close();
  }
});

test('words typed while Send waits go too, and a recording too short to hear stops the report', { timeout: 120_000 }, async (t) => {
  const { open, reports } = await rig(t);
  const { page, error, mic, words, send, talk, hold, gone } = await open(SIZES[0]);
  await words('Typed');
  await talk();
  const up = await hold();
  await mic.click();
  const r = await up.next();
  await send();
  await words('Typed and then some');
  await r.continue();
  assert.equal((await gone()).words, `${SAID}\n\nTyped and then some`);
  await up.off();
  const before = reports().length;
  await words('Typed part');
  await page.evaluate(() => {
    document.querySelector('.help-mic').click();
    const go = setInterval(() => {
      if (!document.querySelector('.help-mic.on')) return;
      clearInterval(go);
      document.querySelector('[data-help-send]').click();
    }, 5);
  });
  await error.filter({ hasText: 'Nothing was recorded.' }).waitFor();
  assert.equal(reports().length, before);
});

test('closed while Send waits: it still goes, and a note that can\'t be saved is said on the page', { timeout: 120_000 }, async (t) => {
  const { open, reports } = await rig(t);
  const { page, line, words, send, talk, hold, gone } = await open(SIZES[1]);
  const up = await hold();
  for (const works of [false, true]) {
    await words('Typed part');
    if (!(await line.isVisible())) await talk();
    await send();
    const r = await up.next();
    await page.click('.help-x');
    const before = reports().length;
    if (works) await r.continue();
    else {
      await r.abort();
      await page.locator('.help-toast', { hasText: "Your report wasn't sent." }).waitFor();
      assert.equal(reports().length, before);
    }
    if (works) await page.locator('.help-done').waitFor({ state: 'attached' }); // the closed panel has heard it went
    await page.locator('.help-tab').click();
  }
  assert.equal(reports().at(-1).words, `${SAID}\n\nTyped part`);
  assert.equal(await line.isVisible(), false, 'gone with its report');
  // Closed while still talking: that is a change of mind, and nothing is kept.
  await talk();
  await page.click('.help-x');
  await page.locator('.help-tab').click();
  assert.equal(await line.isVisible(), false);
  await up.off();
  await words('Only this');
  await send();
  assert.equal((await gone()).words, 'Only this');
});

test('a lost answer or a failed report never leaves the note out of the next one', { timeout: 120_000 }, async (t) => {
  const { db, open, reports } = await rig(t);
  const { page, error, line, words, send, talk, gone } = await open(SIZES[0]);
  // The words went, the answer got lost. A note added before sending again goes too.
  await words('Typed part');
  await page.route('**/api/help', async (r) => {
    await r.fetch();
    await r.abort();
  }, { times: 1 });
  await send();
  await error.waitFor();
  await talk();
  await send();
  assert.equal((await gone()).words, `${SAID}\n\nTyped part`);
  // The report itself fails after it was taken: the note is back on the form with the words, and goes with the next Send.
  await words('Typed part');
  await talk();
  await page.route('**/api/help', async (r) => {
    const res = await r.fetch();
    const j = await res.json();
    await until(() => reports().at(-1).status === 'sent');
    db.prepare("UPDATE help_reports SET status = 'failed', title = NULL, error = 'It broke.' WHERE id = ?").run(j.id);
    await r.fulfill({ response: res, json: { ...j, status: 'failed', error: 'It broke.' } });
  }, { times: 1 });
  await send();
  await error.filter({ hasText: 'It broke.' }).waitFor();
  assert.match(await line.textContent(), /^Voice note 0:0\d, typed up when you send$/);
  const n = reports().length;
  await send();
  assert.equal((await gone()).words, `${SAID}\n\nTyped part`);
  assert.equal(reports().length, n + 1);
});

test('a note that can\'t be typed up: the list offers the words without it, in those words', { timeout: 120_000 }, async (t) => {
  const { db, open, reports } = await rig(t);
  const { page, error, line, words, send, talk, shot } = await open(SIZES[1]);
  await words('Typed part');
  await talk();
  await page.route('**/api/help', async (r) => {
    await until(() => !db.prepare("SELECT 1 FROM files WHERE transcript_status = 'pending'").get());
    db.prepare("UPDATE files SET transcript_status = 'failed', transcript_error = 'no speech heard'").run();
    await r.continue();
  }, { times: 1 });
  await send();
  await error.filter({ hasText: "The voice note couldn't be typed up" }).waitFor();
  assert.equal(await line.isVisible(), false, 'it would only fail again');
  await shot('not-typed-up');
  await page.goto(new URL('/feedback', page.url()).href);
  await pageReady(page);
  const again = page.locator('[data-help-retry]');
  assert.equal(await again.textContent(), 'Send without the voice note');
  await again.click();
  await page.locator('a[href^="/feedback/"]').waitFor();
  assert.deepEqual(reports().map((r) => [r.words, r.status]), [['Typed part', 'sent']]);
});
