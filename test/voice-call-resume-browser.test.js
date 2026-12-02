import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, execSync } from 'node:child_process';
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
const { VOICE_URL, VOICE_TOKEN, VOICE_APP_PORT, VOICE_SERVICE_RESTART } = process.env;

async function waitFor(fn, ms, what) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`${what}: not in time`);
}

// A call about all the work stays on until the owner hangs up. On an Android-sized phone
// against the real voice service: he asks for a task to be paused (done at once), the app restarts
// mid-call and the voice service restarts mid-call (VOICE_SERVICE_RESTART, a shell command), and
// each time the page gets the line back and the same call carries on, answering what he asks next.
//   VOICE_URL=http://127.0.0.1:3172 VOICE_TOKEN=... VOICE_APP_PORT=3170 VOICE_SERVICE_RESTART='...' \
//     node --test test/voice-call-resume-browser.test.js
test('a long call: actions on tasks, the app and the voice service restart, the call carries on', { timeout: 300000, skip: (!fs.existsSync(CHROME) && 'no Chrome') || ((!VOICE_URL || !VOICE_TOKEN || !VOICE_APP_PORT) && 'needs the voice service (VOICE_URL, VOICE_TOKEN, VOICE_APP_PORT)') }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'call-r-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const shots = process.env.SHOTS_DIR || '';
  const speech = path.join(dir, 'talk.wav');
  // What he says, with gaps for the answers and the restarts (Chrome plays the file once through).
  const parts = [['quiet', 4], ['say', 'Please pause the new banner task.'], ['quiet', 14], ['say', 'Can you get Max to check when the Acme quote runs out?'], ['quiet', 30], ['say', 'What needs my answer at the moment?'], ['quiet', 45], ['say', 'Which task did I ask you to pause earlier?'], ['quiet', 60]];
  const inputs = [];
  const chain = [];
  parts.forEach(([kind, v], i) => {
    if (kind === 'quiet') inputs.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono');
    else inputs.push('-f', 'lavfi', '-i', `flite=text=${v}:voice=slt`);
    chain.push(kind === 'quiet' ? `[${i}]atrim=0:${v}[p${i}]` : `[${i}]aresample=48000[p${i}]`);
  });
  execFileSync('ffmpeg', ['-y', '-v', 'error', ...inputs, '-filter_complex', `${chain.join(';')};${parts.map((_, i) => `[p${i}]`).join('')}concat=n=${parts.length}:v=0:a=1`, '-ac', '1', speech]);

  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  t.after(() => console.log(ctx.db.prepare('SELECT id, who, text, cut FROM call_lines ORDER BY at, id').all().map((l) => `${l.id} ${l.who}: ${l.text}${l.cut ? ' [cut]' : ''}`).join('\n')));
  const voice = createVoice({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, url: VOICE_URL, token: VOICE_TOKEN, log: quiet });
  t.after(() => voice.stop());
  setCalls(true);
  t.after(() => setCalls(false));
  const app = createApp({ voice, db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  // Every socket of the app, the call's included: a restart cuts them all (the process ends).
  const sockets = new Set();
  const listen = () =>
    new Promise((r) => {
      const s = app.listen(Number(VOICE_APP_PORT), '127.0.0.1', () => r(s));
    }).then((s) => {
      s.on('connection', (c) => {
        sockets.add(c);
        c.on('close', () => sockets.delete(c));
      });
      voice.attach(s);
      return s;
    });
  const step = (m) => console.log(`${new Date().toISOString().slice(11, 19)} ${m}`);
  let server = await listen();
  t.after(() => {
    server.close();
    for (const c of sockets) c.destroy();
  });
  const base = `http://127.0.0.1:${VOICE_APP_PORT}`;
  await ctx.tasks.create({ brand: 'SC', project: 'Content', title: 'Quote for Acme', brief: 'Quote', start: false });
  await ctx.tasks.create({ brand: 'SC', project: 'Content', title: 'New banner for the website', brief: 'Banner', start: false });
  await ctx.tasks.update('SC-1', { status: 'needs_you', needs: 'Approve the £400 quote for Acme', options: ['Send it', 'Hold'] });
  const chat = await ctx.tasks.ensureChat(null);

  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${speech}%noloop`, '--autoplay-policy=no-user-gesture-required'] });
  t.after(() => browser.close());
  const phone = await browser.newContext({
    viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.6, isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36',
  });
  await phone.grantPermissions(['microphone'], { origin: base });
  const page = await phone.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${base}/`);
  await page.locator('header.top [data-call]').tap();
  const view = page.locator('dialog.callview');
  await view.waitFor();
  await waitFor(async () => (await view.getAttribute('data-state')) === 'listening', 30000, 'the call connects');
  const callId = await view.getAttribute('data-call');
  assert.ok(callId, 'the page knows its call');
  const said = async () => (await view.locator('.cv-lines').textContent({ timeout: 2000 }).catch(() => '')) || '';

  // 1. Pause a task by voice: done by the app at once, and said.
  step('call connected');
  await waitFor(() => getTask(ctx.db, 'SC-2').paused_at, 40000, 'the banner task is paused from the call');
  step('banner task paused');

  // 2. Work for the full assistant goes to its task and runs alongside the call; its answer is read
  // out on the call when it comes back, and the call carries on.
  const acme = getTask(ctx.db, 'SC-1');
  const sent = await waitFor(() => ctx.adapter.runs.find((r) => r.sessionId === acme.session_id && /Relayed from Voice call/.test(JSON.stringify(r.input))), 40000, 'the request reaches the Acme task');
  step('request reached the Acme task');
  assert.match(JSON.stringify(sent.input), /acme|quote/i);
  ctx.adapter.messagesBySession[acme.session_id] = [{ role: 'assistant', content: 'The Acme quote is valid until Friday 27 November.', timestamp: Date.now() / 1000 }];
  ctx.adapter.status[sent.id] = { status: 'completed' };
  ctx.tasks.hub.emit(`task:${acme.id}`, { type: 'run_end' });
  await waitFor(async () => /27|friday/i.test(await said()), 40000, 'its answer is read out on the call');
  step('the answer was read out');
  await waitFor(async () => /paus/i.test((await view.locator('.cv-assistant').last().textContent()) || ''), 20000, 'it says it paused it');
  if (shots) await page.screenshot({ path: path.join(shots, 'resume-1-paused-412.png') });

  // 3. The app restarts mid-call: every connection cut, then back on the same port.
  step('restarting the app');
  server.close();
  for (const c of sockets) c.destroy();
  await waitFor(async () => (await view.getAttribute('data-state')) === 'reconnecting', 10000, 'the page shows it is reconnecting');
  if (shots) await page.screenshot({ path: path.join(shots, 'resume-2-reconnecting-412.png') });
  await new Promise((r) => setTimeout(r, 2000));
  server = await listen();
  step('app back');
  await waitFor(async () => /line dropped/i.test(await said()), 30000, 'the call comes back');
  step('call back after the app restart');
  assert.equal(await view.getAttribute('data-call'), callId, 'the same call');
  // He carries on: the answer comes from the overview.
  await waitFor(async () => /acme/i.test(await said()), 40000, 'what needs him is answered after the restart');
  step('answered what needs him');
  if (shots) await page.screenshot({ path: path.join(shots, 'resume-3-after-app-restart-412.png') });

  // 4. The voice service restarts mid-call (it is picked up again from the transcript).
  if (VOICE_SERVICE_RESTART) {
    const before = (await said()).match(/line dropped/gi).length;
    step('restarting the voice service');
    execSync(VOICE_SERVICE_RESTART, { stdio: 'inherit' });
    step('voice service back');
    await waitFor(async () => ((await said()).match(/line dropped/gi) || []).length > before, 90000, 'the call comes back after the service restart');
    assert.equal(await view.getAttribute('data-call'), callId, 'still the same call');
    await waitFor(async () => /banner/i.test((await view.locator('.cv-assistant').last().textContent()) || ''), 60000, 'it still knows from earlier in the call which task it paused');
    if (shots) await page.screenshot({ path: path.join(shots, 'resume-4-after-service-restart-412.png') });
  }
  assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM calls').get().n, 1, 'one call throughout');
  assert.match(await view.locator('.cv-cost').textContent(), /^\$0\.\d{2,3} so far$/, 'what the call has used, to the tenth of a cent');

  // 5. Only hanging up ends it; the whole call is one transcript in the big picture chat.
  await view.locator('.cv-end').tap();
  await waitFor(() => ctx.db.prepare('SELECT ended_at FROM calls WHERE id = ?').get(Number(callId))?.ended_at, 10000, 'hanging up ends the call');
  const lines = ctx.db.prepare('SELECT who, text FROM call_lines WHERE call_id = ? ORDER BY at, id').all(Number(callId));
  assert.ok(lines.some((l) => /pause/i.test(l.text) && l.who === 'owner'));
  assert.ok(lines.some((l) => /acme/i.test(l.text) && l.who === 'assistant'));
  assert.ok(voice.callsFor(chat.id).length === 1);
  assert.deepEqual(errors, []);
  console.log(lines.map((l) => `${l.who}: ${l.text}`).join('\n'));
});
