import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createFiles } from '../src/files.js';
import { createTranscriber } from '../src/transcribe.js';
import { createVoiceSends } from '../src/voicesend.js';
import { createApp } from '../src/server.js';
import { quiet, setup } from './helpers.js';

const CHROME = '/usr/bin/google-chrome';
const ANDROID = { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.6, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36' };
const LONG_S = Number(process.env.LONG_NOTE_S || 65);
async function until(fn, ms, what = 'the page') {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`${what}: not in time`);
}

// Long voice notes used to sit on "Sending · typing up the voice note" while Whisper
// worked (about a third of the note's length) and a dropped connection in that time failed the send.
// On a phone-sized screen: a long note whose upload is cut off twice and whose send is cut off after
// the server took it (the answer lost), with Whisper taking a third of the note's length. It shows as
// sent at once, never "Not sent", and reaches the session once with its words. Then a note recorded
// while uploads fail, the page reloaded mid-retry: it is uploaded after the reload, back in the box.
test('long voice notes on a phone: dropped upload and send are retried, shown as sent at once, delivered once', { timeout: 600000, skip: !fs.existsSync(CHROME) && 'no Chrome' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsend-b-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const shots = process.env.SHOTS_DIR || '';
  const speech = path.join(dir, 'speech.wav');
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'flite=text=Offer general SEO and link building too.:voice=slt', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-filter_complex', '[0]aresample=48000[s];[1]atrim=0:6[q];[s][q]concat=n=2:v=0:a=1', '-ac', '1', speech]);
  let said = 0;
  const svc = http.createServer((req, res) => {
    let n = 0;
    req.on('data', (c) => (n += c.length));
    req.on('end', () => {
      // About a third of the note's length, as Whisper on the app's host (48 kbit/s Opus ~ 6 KB/s).
      const secs = n / 6000;
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ text: `Long voice note number ${++said}.` }));
      }, Math.min(30_000, (secs / 3) * 1000));
    });
  });
  await new Promise((r) => svc.listen(0, '127.0.0.1', r));
  t.after(() => svc.close());
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const transcriber = createTranscriber({ db: ctx.db, url: `http://127.0.0.1:${svc.address().port}`, token: 'tok', log: quiet });
  const files = createFiles({ db: ctx.db, dir, transcriber, log: quiet });
  const voiceSends = createVoiceSends({ db: ctx.db, tasks: ctx.tasks, files, log: quiet, onChange: (id) => ctx.tasks.changed(id) });
  transcriber.onChange = (id, fileId) => {
    ctx.tasks.changed(id);
    if (fileId) voiceSends.typed(fileId);
  };
  t.after(() => voiceSends.stop());
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, files, voiceSends, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${speech}`] });
  t.after(() => browser.close());
  await ctx.tasks.create({ brand: 'SC', project: 'Content', title: 'Site rebuild', brief: 'b', start: false });
  const taskId = ctx.db.prepare("SELECT id FROM tasks WHERE ref = 'SC-1'").get().id;
  const c = await browser.newContext(ANDROID);
  await c.grantPermissions(['microphone'], { origin: base });
  const page = await c.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const shot = (n) => shots && page.screenshot({ path: path.join(shots, `sys708-android-${n}.png`) });
  const inputs = () => [...ctx.adapter.runs.map((r) => JSON.stringify(r.input)), ...ctx.db.prepare('SELECT text FROM queued WHERE task_id = ?').all(taskId).map((q) => JSON.stringify(q.text))].join('\n');
  const notSent = () => page.locator('text=Not sent').count();

  // The connection drops: the first two uploads and the first send (after the server took it).
  let puts = 0;
  let posts = 0;
  await page.route('**/t/SC-1/upload**', async (route) => (++puts <= 2 ? route.abort('connectionreset') : route.continue()));
  await page.route('**/t/SC-1/message', async (route) => {
    if (++posts === 1) {
      await route.fetch(); // the server has it; the phone never hears back
      return route.abort('connectionreset');
    }
    return route.continue();
  });
  await page.goto(`${base}/t/SC-1`);
  const form = page.locator('form.composer');

  // 1. A long note, recorded and sent with the recording bar's Send.
  await form.locator('.mic').tap();
  await form.locator('.rec-bar').waitFor();
  await page.waitForTimeout(LONG_S * 1000);
  await shot('1-recording');
  await form.locator('.send').tap();
  await until(async () => (await form.locator('.chip-file.busy').count()) > 0, 5000, 'uploading shows');
  await until(async () => /Reconnecting/.test((await form.locator('.chip-file.busy').textContent().catch(() => '')) || ''), 10000, 'the dropped upload says it is still going');
  await shot('2-upload-retrying');
  const held = page.locator('[data-part="queue"] li.held');
  await until(() => held.count(), 30000, 'the message shows as sent and being typed up');
  const shownAt = Date.now();
  assert.match(await held.locator('.sendstate').textContent(), /Sent · .*typing up the voice note/);
  assert.equal(await held.locator('audio').count(), 1, 'the note plays from the message');
  assert.equal(await notSent(), 0);
  await shot('3-sent-typing-up');
  assert.equal(puts, 3, 'two dropped uploads, then it went');
  assert.equal(await page.locator('[data-part="outbox"] li').count(), 0, 'shown once: the server copy only, not the page copy as well');
  await until(() => /Long voice note number 1\./.test(inputs()), 60000, 'the words reach the session');
  console.log(`typed up and delivered ${((Date.now() - shownAt) / 1000).toFixed(1)}s after it showed as sent`);
  await until(async () => (await held.count()) === 0, 10000, 'the held bubble goes once it is in the thread');
  assert.equal((inputs().match(/Long voice note number 1\./g) || []).length, 1, 'delivered once, though sent twice');
  assert.equal(await notSent(), 0, 'never "Not sent"');
  await shot('4-delivered');

  // 2. Uploads failing outright; the page reloads while the note is still trying. After the reload
  //    it uploads from the phone's copy and is back in the box, ready to send.
  ctx.adapter.runs.forEach((x) => (ctx.adapter.status[x.id] = { status: 'completed' }));
  await page.unroute('**/t/SC-1/upload**');
  let blocked = true;
  await page.route('**/t/SC-1/upload**', (route) => (blocked ? route.abort('internetdisconnected') : route.continue()));
  await form.locator('.mic').tap();
  await form.locator('.rec-bar').waitFor();
  await page.waitForTimeout(8000);
  await form.locator('.rec-stop').tap();
  await until(async () => /Reconnecting/.test((await form.locator('.chip-file.busy').textContent().catch(() => '')) || ''), 10000, 'still uploading');
  await shot('5-upload-failing');
  blocked = false;
  await page.reload();
  await page.locator('form.composer .chip-voice').waitFor({ timeout: 20000 });
  assert.match(await page.locator('form.composer .chip-voice .chip-name').textContent(), /^Voice note · 0:0[7-9]$/);
  await shot('6-back-after-reload');
  await page.locator('form.composer .send').tap();
  await until(() => /Long voice note number 2\./.test(inputs()), 60000, 'the second note reaches the session');
  assert.equal(ctx.db.prepare("SELECT COUNT(*) n FROM files WHERE name LIKE 'voice-note-%' AND task_id IS NULL").get().n, 0, 'no note left attached to nothing');
  assert.equal(await page.evaluate(() => new Promise((ok) => {
    const r = globalThis.indexedDB.open('ttu-voice-notes', 1);
    r.onsuccess = () => {
      const q = r.result.transaction('notes').objectStore('notes').count();
      q.onsuccess = () => ok(q.result);
    };
  })), 0, 'the phone copy is cleared once uploaded');
  assert.deepEqual(errors, []);
  await c.close();
});
