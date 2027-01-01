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
import { getTask } from '../src/db.js';
import { pageReady, quiet, setup } from './helpers.js';

const CHROME = '/usr/bin/google-chrome';
const QS = [
  { question: 'Send the email to Workers Direct?', context: 'The email as it will go.', options: ['Send it', 'Change something'], recommended: 'Send it' },
  { question: 'Send the email to Host Staffing?', options: ['Send it', 'Change something'], recommended: 'Send it' },
  { question: 'Send the email to Quick Placement?', options: ['Send it', 'Change something'] },
];
const SCREENS = [
  { name: 'desktop-1366', context: { viewport: { width: 1366, height: 768 }, userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36' } },
  { name: 'android-412', context: { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.6, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36' } },
];
// Waits for an async check of the page (the shared until() takes a plain one).
async function until(fn, ms, what = 'the page') {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`${what}: not in time`);
}
const text = (loc) => loc.textContent({ timeout: 1000 }).catch(() => '');

// A voice note sent as the answer to question 1 looked lost, because
// question 2 came straight up. Now the panel says which question it was saved to and shows it
// (player and words), a typed answer the same, and Back shows each answer on its own question.
// Screen by screen on Windows-sized desktop Chrome and an Android phone, with Chrome's fake
// microphone; SHOTS_DIR keeps a screenshot of every step.
test('question mode: a voice note or typed answer shows as saved on its question, desktop and phone', { timeout: 240000, skip: !fs.existsSync(CHROME) && 'no Chrome' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qsaved-b-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const shots = process.env.SHOTS_DIR || '';
  const speech = path.join(dir, 'speech.wav');
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'flite=text=Outreach emails should start a conversation and not pitch.:voice=slt', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-filter_complex', '[0]aresample=48000[s];[1]atrim=0:3[q];[s][q]concat=n=2:v=0:a=1', '-ac', '1', speech]);
  // Whisper takes its time, as live (a 48s note took about 20s): the stand-in holds each note until
  // the test has seen the card move on, so "on to question 2 while it is still being typed up" is shown
  // by the order things happened, not by a time limit a busy host could miss (moved on in 3.5 s).
  let typed = Promise.resolve();
  let typeUp = () => {};
  const holdTyping = () => (typed = new Promise((r) => (typeUp = r)));
  const svc = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => typed.then(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: 'Outreach emails should start a conversation, not be a sales pitch.' }));
    }));
  });
  await new Promise((r) => svc.listen(0, '127.0.0.1', r));
  t.after(() => svc.close());

  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const transcriber = createTranscriber({ db: ctx.db, url: `http://127.0.0.1:${svc.address().port}`, token: 'tok', log: quiet });
  const files = createFiles({ db: ctx.db, dir, transcriber, log: quiet });
  // As the app wires it (server.js main): a typed-up note reaches the answer it was sent with.
  transcriber.onChange = (id, fileId) => {
    ctx.tasks.changed(id);
    if (fileId) ctx.tasks.voiceTyped(fileId, files.lineFor(fileId, ''));
  };
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, files, mcpToken: 'secret', log: quiet });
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

  for (const [i, sc] of SCREENS.entries()) {
    const ref = `SC-${i + 1}`;
    await ctx.tasks.create({ brand: 'SC', project: 'Content', title: `Agency emails ${sc.name}`, brief: 'b', start: false });
    ctx.tasks.update(ref, { status: 'needs_you', needs: '3 agency emails', questions: QS });
    const c = await browser.newContext(sc.context);
    await c.grantPermissions(['microphone'], { origin: base });
    const page = await c.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const shot = (n) => shots && page.screenshot({ path: path.join(shots, `${sc.name}-${n}.png`) });
    const tap = (loc) => (sc.context.hasTouch ? loc.tap() : loc.click());
    await page.goto(`${base}/t/${ref}`);
    await pageReady(page);
    holdTyping();
    const reply = page.locator('form.qreply');
    await page.locator('.decide-box').waitFor();
    assert.equal(await page.locator('.qsaved').count(), 0, 'nothing saved yet');
    await shot('1-question-1');

    // Question 1: record a voice note and press Send while it records (one tap stops, uploads and answers).
    await tap(reply.locator('.mic'));
    await reply.locator('.rec-bar').waitFor();
    await page.waitForTimeout(4000);
    await shot('2-recording');
    await tap(reply.locator('.send'));
    const saved = page.locator('.qsaved');
    // Saved and on to question 2 while Whisper is still typing it up (the card used to sit on
    // question 1 for that whole time with the note gone): the typing-up is held until after this.
    await saved.waitFor();
    assert.equal(await text(saved.locator('.ftext')), 'Typing it up…');
    assert.match(await text(saved.locator('.fname')), /^Voice note · 0:0[3-6]$/, 'its length shows at once');
    if (!sc.context.isMobile) await until(async () => /^2 of 3/.test(await text(page.locator(`a.row[data-task="${ref}"] .row-line`))), 10000, 'the list row moves with it');
    await shot('2b-saved-typing-up');
    assert.equal(await text(saved.locator('.qsaved-h')), 'Saved as your answer to question 1');
    assert.equal(await text(saved.locator('.qsaved-q')), QS[0].question);
    assert.match(await text(page.locator('.qprog')), /^Question 2 of 3/);
    const card = saved.locator('.fvoice');
    await card.waitFor();
    assert.match(await text(card.locator('.fname')), /^Voice note · 0:0[3-6]$/);
    typeUp(); // Whisper finishes
    await until(async () => /start a conversation/.test(await text(page.locator('.qsaved .fvoice .ftext'))), 20000);
    assert.equal(await saved.isVisible(), true);
    assert.equal(await reply.locator('textarea').isVisible(), true, 'the answer box for question 2 is still there');
    const row = getTask(ctx.db, ref);
    const q1 = ctx.db.prepare('SELECT q.answer FROM questions q JOIN question_sets s ON s.id = q.set_id WHERE s.task_id = ? AND q.n = 1').get(row.id);
    assert.match(q1.answer, /^\[Attached files\]\n- voice-note-\d{6}\.webm/);
    await until(async () => /start a conversation/.test(ctx.db.prepare('SELECT q.answer FROM questions q JOIN question_sets s ON s.id = q.set_id WHERE s.task_id = ? AND q.n = 1').get(row.id).answer), 10000, 'the words in the stored answer');
    await page.waitForTimeout(1000); // the receipt's entrance has ended
    await shot('3-saved-voice-on-question-2');

    // Question 2: a typed answer, the same receipt with its words.
    await reply.locator('textarea').fill('TEST typed answer for Host Staffing. Cold outreach emails should not be a sales pitch. They should be the start of a conversation. Say who we are, what our relevance is and ask one small, easy question to see if they have the problem we solve.');
    await tap(reply.locator('.send'));
    await until(async () => (await text(page.locator('.qsaved-h'))) === 'Saved as your answer to question 2', 15000);
    assert.equal((await text(page.locator('.qsaved-a'))).trim(), 'TEST typed answer for Host Staffing. Cold outreach emails should not be a sales pitch. They should be the start of a conversation. Say who we are, what our relevance is and ask one small, easy question to see if they have the problem we solve.');
    assert.match(await text(page.locator('.qprog')), /^Question 3 of 3/);
    await page.waitForTimeout(1000);
    await shot('4-saved-typed-on-question-3');

    // Back: question 2 shows its own answer (no receipt for another question); Back again: question 1 shows the voice note.
    await tap(page.locator('form.qnav button[value=back]'));
    await until(async () => /^Question 2 of 3/.test(await text(page.locator('.qprog'))), 15000);
    assert.equal(await page.locator('.qsaved').count(), 0);
    assert.match(await text(page.locator('.qprev')), /^Your answer\s*TEST typed answer for Host Staffing\. Cold outreach/);
    await shot('5-back-question-2');
    await tap(page.locator('form.qnav button[value=back]'));
    await until(async () => /^Question 1 of 3/.test(await text(page.locator('.qprog'))), 15000);
    const prev = page.locator('.qprev');
    assert.equal(await prev.locator('.fvoice audio').count(), 1, 'the voice note plays on question 1');
    assert.match(await text(prev.locator('.ftext')), /start a conversation/);
    assert.doesNotMatch(await text(prev), /Attached files|Bearer/, 'no raw file lines');
    await until(async () => (await prev.locator('audio').evaluate((a) => a.readyState)) >= 1, 5000);
    await prev.scrollIntoViewIfNeeded();
    await shot('6-back-question-1');
    // The task list (desktop) follows to the question now on screen.
    if (!sc.context.isMobile) await until(async () => /^1 of 3/.test(await text(page.locator(`a.row[data-task="${ref}"] .row-line`))), 10000, 'the list row');
    assert.deepEqual(errors, []);
    await c.close();
  }
});
