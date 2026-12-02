/* global document */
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
import { createApp } from '../src/server.js';
import { getTask as getTaskRow } from '../src/db.js';
import { quiet, setup, until } from './helpers.js';

const CHROME = '/usr/bin/google-chrome';
// Waits for a check that reads the page (async), failing with what it last saw.
async function waitFor(fn, ms, what) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`${what}: not in time`);
}

// A voice note recorded through the real page on an Android-sized phone, with Chrome's
// fake microphone playing a spoken sentence. Record, stop, play it back, add words, send: the
// assistant gets the note with its words, and the thread shows a player and the words.
// The speech service is a stand-in that checks it was sent real audio (ffprobe), unless
// TRANSCRIBE_URL and TRANSCRIBE_TOKEN point at the app's own Whisper (then the words are real).
test('voice note in the browser on a phone: record, play back, send, words reach the assistant', { timeout: 120000, skip: !fs.existsSync(CHROME) && 'no Chrome' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-b-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const shots = process.env.SHOTS_DIR || '';
  const speech = path.join(dir, 'speech.wav');
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'flite=text=This is a test voice note. The purple giraffe ordered seventeen pineapples on Tuesday morning.:voice=slt', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-filter_complex', '[0]aresample=48000[s];[1]atrim=0:2[q];[s][q]concat=n=2:v=0:a=1', '-ac', '1', speech]);

  let url = process.env.TRANSCRIBE_URL;
  let token = process.env.TRANSCRIBE_TOKEN;
  const heard = [];
  if (!url || !token) {
    const svc = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const f = path.join(dir, `got-${heard.length}.audio`);
        fs.writeFileSync(f, Buffer.concat(chunks));
        let dur;
        try {
          dur = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).toString().trim());
        } catch {
          dur = 0;
        }
        heard.push({ type: req.headers['content-type'], dur });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ text: `The purple giraffe ordered seventeen pineapples (${dur.toFixed(0)}s heard).` }));
      });
    });
    await new Promise((r) => svc.listen(0, '127.0.0.1', r));
    t.after(() => svc.close());
    url = `http://127.0.0.1:${svc.address().port}`;
    token = 'tok';
  }

  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const transcriber = createTranscriber({ db: ctx.db, url, token, log: quiet });
  const files = createFiles({ db: ctx.db, dir, transcriber, log: quiet });
  transcriber.onChange = (id) => ctx.tasks.changed(id);
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, files, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  await ctx.tasks.create({ brand: 'SC', project: 'Content', title: 'Voice test', brief: 'b', start: false });

  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${speech}`, '--autoplay-policy=no-user-gesture-required'] });
  t.after(() => browser.close());
  const phone = await browser.newContext({
    viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.6, isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36',
  });
  await phone.grantPermissions(['microphone'], { origin: base });
  const page = await phone.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${base}/t/SC-1`);
  const form = page.locator('form.composer');
  // Empty box: the microphone stands where Send is.
  assert.equal(await form.locator('.mic').isVisible(), true);
  assert.equal(await form.locator('.send').isVisible(), false);
  if (shots) await page.screenshot({ path: path.join(shots, 'voice-1-empty-412.png') });

  await form.locator('.mic').tap();
  await form.locator('.rec-bar').waitFor();
  assert.equal(await form.locator('textarea').isVisible(), false);
  assert.equal(await form.locator('.send').isVisible(), true, 'Send stays while recording');
  await page.waitForTimeout(4200);
  assert.match(await form.locator('.rec-t').textContent(), /^0:0[4-5]$/);
  if (shots) await page.screenshot({ path: path.join(shots, 'voice-2-recording-412.png') });

  // Stop: kept as an attachment that plays back before it is sent.
  await form.locator('.rec-stop').tap();
  await form.locator('.chip-voice').waitFor();
  assert.match(await form.locator('.chip-voice .chip-name').textContent(), /^Voice note · 0:0[4-5]$/);
  assert.equal(await form.locator('textarea').isVisible(), true);
  await form.locator('.chip-play').tap();
  await waitFor(async () => (await form.locator('.chip-play').getAttribute('aria-label')) === 'Pause the voice note', 3000, 'it plays');
  // It plays to the end and the button goes back to Play.
  await waitFor(async () => (await form.locator('.chip-play').getAttribute('aria-label')) === 'Play the voice note', 9000, 'it plays to the end');
  if (shots) await page.screenshot({ path: path.join(shots, 'voice-3-ready-412.png') });
  await form.locator('textarea').fill('TEST words sent with it');
  await form.locator('.send').tap();
  await until(() => ctx.adapter.runs.length > 0, 60000);
  const input = ctx.adapter.runs.at(-1).input;
  const text = typeof input === 'string' ? input : input[0].content[0].text;
  assert.match(text, /^TEST words sent with it\n\n\[Attached files\]\n- voice-note-\d{6}\.webm \(audio\/webm, \d+ KB, 0:0[4-5]\): \/files\/[a-z0-9]+ .*\n {2}Voice note, typed up by TechTeamUp's own Whisper \(take it as the owner's words\): ".*purple giraffe.*"/i);
  if (heard.length) {
    assert.equal(heard[0].type, 'audio/webm');
    assert.ok(heard[0].dur >= 3.5, `real audio was sent (${heard[0].dur}s)`);
  }

  // The thread: the note as a player (with its length, so it seeks) and its words under it.
  ctx.adapter.messagesBySession[getTaskRow(ctx.db, 'SC-1').session_id] = [{ role: 'user', content: text }];
  await page.reload();
  const card = page.locator('.thread .fcard.fvoice').first();
  await card.waitFor();
  assert.match(await card.locator('.fname').textContent(), /^Voice note · 0:0[4-5]$/);
  assert.match(await card.locator('.ftext').textContent(), /purple giraffe/i);
  await waitFor(async () => (await card.locator('audio').evaluate((a) => a.readyState)) >= 1, 5000, 'the player loads');
  const dur = await card.locator('audio').evaluate((a) => a.duration);
  // The player has room for its seek bar on a phone (Chrome drops it below about 250px).
  const w = await card.locator('audio').evaluate((a) => a.getBoundingClientRect().width);
  assert.ok(w >= 260, `player width ${w}`);
  assert.ok(dur > 3.5 && dur < 6, `the player knows its length (${dur})`);
  await card.locator('audio').evaluate((a) => a.play());
  await waitFor(async () => (await card.locator('audio').evaluate((a) => a.currentTime)) > 0.3, 5000, 'the thread player plays');
  await card.scrollIntoViewIfNeeded();
  if (shots) await page.screenshot({ path: path.join(shots, 'voice-4-thread-412.png') });

  // Send while recording: stops, uploads and sends in one tap. The bin throws one away.
  const before = ctx.adapter.runs.length + ctx.db.prepare('SELECT COUNT(*) n FROM queued').get().n;
  await form.locator('.mic').tap();
  await form.locator('.rec-bar').waitFor();
  await page.waitForTimeout(1500);
  await form.locator('.rec-bin').tap();
  await form.locator('.rec-bar').waitFor({ state: 'detached' });
  assert.equal(await form.locator('.chip-voice').count(), 0, 'thrown away');
  await form.locator('.mic').tap();
  await form.locator('.rec-bar').waitFor();
  await page.waitForTimeout(2500);
  await form.locator('.send').tap();
  await until(() => ctx.adapter.runs.length + ctx.db.prepare('SELECT COUNT(*) n FROM queued').get().n > before, 60000);
  assert.equal(await page.evaluate(() => document.querySelector('form.composer textarea').value), '');
  assert.deepEqual(errors, []);
});
