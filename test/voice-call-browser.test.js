/* global window, document, AudioBufferSourceNode, RTCPeerConnection */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { createVoice } from '../src/voice.js';
import { setCalls } from '../src/views.js';
import { getTask } from '../src/db.js';
import { quiet, setup } from './helpers.js';

const CHROME = '/usr/bin/google-chrome';
const { VOICE_URL, VOICE_TOKEN, VOICE_APP_PORT } = process.env;

async function waitFor(fn, ms, what) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`${what}: not in time`);
}

// A whole voice call through the real page on an Android-sized phone, against the app's
// own voice service (speech to text, the quick voice model, the voice). Chrome's fake microphone
// asks a question about the task; the call screen shows what was heard and the answer, the
// answer is played, and after hanging up the call is in the task's conversation.
// Needs the voice service running with APP_INTERNAL_URL at http://127.0.0.1:<VOICE_APP_PORT>:
//   VOICE_URL=http://127.0.0.1:3172 VOICE_TOKEN=... VOICE_APP_PORT=3170 node --test test/voice-call-browser.test.js
test('voice call on a phone: ask about the task, hear the answer, the call is kept in the task', { timeout: 180000, skip: (!fs.existsSync(CHROME) && 'no Chrome') || ((!VOICE_URL || !VOICE_TOKEN || !VOICE_APP_PORT) && 'needs the voice service (VOICE_URL, VOICE_TOKEN, VOICE_APP_PORT)') }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'call-b-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const shots = process.env.SHOTS_DIR || '';
  const speech = path.join(dir, 'ask.wav');
  // One question, then quiet long enough for the answer before Chrome plays the file again.
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-f', 'lavfi', '-i', 'flite=text=Which day is the van booked for?:voice=slt', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-filter_complex', '[0]atrim=0:3[a];[1]aresample=48000[s];[2]atrim=0:25[q];[a][s][q]concat=n=3:v=0:a=1', '-ac', '1', speech]);

  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const voice = createVoice({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, url: VOICE_URL, token: VOICE_TOKEN, log: quiet });
  setCalls(true);
  t.after(() => setCalls(false));
  const app = createApp({ voice, db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(Number(VOICE_APP_PORT), '127.0.0.1', () => r(s));
  });
  voice.attach(server);
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${VOICE_APP_PORT}`;
  await ctx.tasks.create({ brand: 'SC', project: 'Content', title: 'Van hire for the trade show', brief: 'Book a van for the show', start: false });
  const task = getTask(ctx.db, 'SC-1');
  ctx.adapter.messagesBySession[task.session_id] = [
    { role: 'user', content: 'Book a van for the show', timestamp: Date.now() / 1000 - 600 },
    { role: 'assistant', content: 'Done: the van is booked with Hertz in Chelmsford for Thursday at 8am, collection from the Springfield Road branch.', timestamp: Date.now() / 1000 - 500 },
  ];

  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${speech}`, '--autoplay-policy=no-user-gesture-required'] });
  t.after(() => browser.close());
  const phone = await browser.newContext({
    viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.6, isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36',
  });
  await phone.grantPermissions(['microphone'], { origin: base });
  // Count the voice's audio actually started on the speaker.
  await phone.addInitScript(() => {
    window.__pcs = [];
    const PC = RTCPeerConnection;
    window.RTCPeerConnection = function (...a) {
      const pc = new PC(...a);
      window.__pcs.push(pc);
      return pc;
    };
    window.RTCPeerConnection.prototype = PC.prototype;
    window.__played = 0;
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...a) {
      window.__played++;
      return start.apply(this, a);
    };
  });
  const page = await phone.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto(`${base}/t/SC-1`);
  const btn = page.locator('.call-btn');
  assert.equal(await btn.isVisible(), true, 'Call is in the task header');
  if (shots) await page.screenshot({ path: path.join(shots, 'call-1-task-412.png') });
  await btn.tap();
  const view = page.locator('dialog.callview');
  await view.waitFor();
  await waitFor(async () => (await view.getAttribute('data-state')) === 'listening', 20000, 'the call connects and listens');
  if (shots) await page.screenshot({ path: path.join(shots, 'call-2-listening-412.png') });
  const owner = await waitFor(async () => (await view.locator('.cv-owner').count()) && view.locator('.cv-owner').first().textContent(), 20000, 'what was said is heard');
  assert.match(owner, /van/i);
  const answer = await waitFor(async () => (await view.locator('.cv-assistant').count()) > 1 && view.locator('.cv-assistant').nth(1).textContent(), 20000, 'the answer');
  assert.match(answer, /Thursday/i, `answered from the task: ${answer}`);
  if (shots) await page.screenshot({ path: path.join(shots, 'call-3-answered-412.png') });
  const timing = JSON.parse(await view.getAttribute('data-last-timing'));
  assert.ok(timing.first_audio > 0 && timing.first_audio < 4, `voice started ${timing.first_audio}s after the end of the question`);
  assert.ok((await page.evaluate(() => window.__played)) >= 2, 'the greeting and the answer played');
  // The voice reached the speaker through the in-page WebRTC connection (so a phone plays it as a
  // call, not as media): the receiving end got real sound, and its audio element is playing it.
  assert.equal(await view.getAttribute('data-route'), 'call', 'the voice goes through the call channel');
  const heardEnergy = await page.evaluate(async () => {
    let energy = 0;
    for (const pc of window.__pcs) (await pc.getStats()).forEach((r) => { if (r.type === 'inbound-rtp' && r.kind === 'audio') energy += r.totalAudioEnergy || 0; });
    const el = [...document.querySelectorAll('audio')].find((a) => a.srcObject);
    return { energy, playing: !!el && !el.paused };
  });
  assert.ok(heardEnergy.energy > 0.01, `sound came through the call channel (${heardEnergy.energy})`);
  assert.equal(heardEnergy.playing, true, 'the call channel is playing');
  await page.waitForTimeout(3000);

  await view.locator('.cv-end').tap();
  await waitFor(async () => !(await page.locator('dialog.callview').count()), 5000, 'the call screen closes');
  await page.reload();
  const log = page.locator('.thread .t-call').first();
  await log.waitFor();
  assert.match(await log.locator('summary').textContent(), /Voice call, 1 min/);
  await log.locator('summary').tap();
  const words = await log.locator('.call-lines').textContent();
  assert.match(words, /van/i);
  assert.match(words, /Thursday/i);
  await page.waitForTimeout(600);
  if (shots) await page.screenshot({ path: path.join(shots, 'call-4-in-thread-412.png') });

  // The top bar's Call button, on the home screen: a call about all the work (the big picture chat).
  await page.goto(`${base}/`);
  const top = page.locator('header.top [data-call]');
  assert.equal(await top.isVisible(), true, 'Call is in the top bar');
  if (shots) await page.screenshot({ path: path.join(shots, 'call-5-home-412.png') });
  await top.tap();
  const all = page.locator('dialog.callview');
  await all.waitFor();
  assert.equal(await all.locator('.cv-task').textContent(), 'All your work');
  await waitFor(async () => (await all.getAttribute('data-state')) === 'listening', 20000, 'the whole-work call connects');
  if (shots) await page.screenshot({ path: path.join(shots, 'call-6-all-work-412.png') });
  await all.locator('.cv-end').tap();
  await waitFor(async () => !(await page.locator('dialog.callview').count()), 5000, 'it closes');
  assert.deepEqual(errors, []);
  console.log(`timing: ${JSON.stringify(timing)}; heard "${owner.trim()}"; answered "${answer.trim()}"`);
});
