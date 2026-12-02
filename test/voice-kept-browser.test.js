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
import { quiet, setup } from './helpers.js';

const CHROME = '/usr/bin/google-chrome';
const QS = [1, 2, 3].map((n) => ({ question: `Question ${n}: approve this?`, options: ['Approve', 'Change something'] }));
const SCREENS = [
  { name: 'desktop-1366', context: { viewport: { width: 1366, height: 768 }, userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36' } },
  { name: 'android-412', context: { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.6, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36' } },
];
async function until(fn, ms, what = 'the page') {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`${what}: not in time`);
}

// Voice notes recorded on a question must never be lost. A live update of the
// task mid-recording took the recording bar off the screen while the microphone ran on, so the next
// tap only stopped it and the note was left attached to nothing. Here: a live update (the agent
// touching the task, a file strip appearing) during a recording, then Send; a stopped note waiting
// to send, then a reload; and every note's words reach the session with the answers.
test('voice answers are never lost: live update mid-recording, reload before sending, words reach the session', { timeout: 300000, skip: !fs.existsSync(CHROME) && 'no Chrome' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vkept-b-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const shots = process.env.SHOTS_DIR || '';
  const speech = path.join(dir, 'speech.wav');
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'flite=text=Offer general SEO as well.:voice=slt', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-filter_complex', '[0]aresample=48000[s];[1]atrim=0:9[q];[s][q]concat=n=2:v=0:a=1', '-ac', '1', speech]);
  let said = 0;
  const svc = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: `Voice answer number ${++said}.` }));
    }, 2000));
  });
  await new Promise((r) => svc.listen(0, '127.0.0.1', r));
  t.after(() => svc.close());
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const transcriber = createTranscriber({ db: ctx.db, url: `http://127.0.0.1:${svc.address().port}`, token: 'tok', log: quiet });
  const files = createFiles({ db: ctx.db, dir, transcriber, log: quiet });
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
    await ctx.tasks.create({ brand: 'SC', project: 'Content', title: `Build ${sc.name}`, brief: 'b', start: false });
    ctx.tasks.update(ref, { status: 'needs_you', needs: 'Three decisions', questions: QS });
    const taskId = ctx.db.prepare('SELECT id FROM tasks WHERE ref = ?').get(ref).id;
    const answerOf = (n) => ctx.db.prepare('SELECT q.answer FROM questions q JOIN question_sets s ON s.id = q.set_id WHERE s.task_id = ? AND q.n = ?').get(taskId, n).answer || '';
    const c = await browser.newContext(sc.context);
    await c.grantPermissions(['microphone'], { origin: base });
    const page = await c.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const shot = (n) => shots && page.screenshot({ path: path.join(shots, `kept-${sc.name}-${n}.png`) });
    const tap = (loc) => (sc.context.hasTouch ? loc.tap() : loc.click());
    const prog = () => page.locator('.qprog').textContent({ timeout: 1000 }).catch(() => '');
    await page.goto(`${base}/t/${ref}`);
    const reply = page.locator('form.qreply');

    // 1. Recording on question 1; the task changes twice meanwhile (as when the agent updates it,
    //    and a file strip appearing above the answer box). The recording stays on screen.
    await tap(reply.locator('.mic'));
    await reply.locator('.rec-bar').waitFor();
    await page.waitForTimeout(1500);
    ctx.tasks.changed(taskId);
    await page.waitForTimeout(1200);
    ctx.db.prepare("INSERT INTO files (id, source, path, name, mime, kind, size, status, cached, task_id, created_at) VALUES (?, 'upload', ?, 'mock.png', 'image/png', 'image', 10, 'ok', ?, ?, ?)").run(`pic${i}`, speech, speech, taskId, Date.now());
    ctx.db.prepare('UPDATE tasks SET context = ? WHERE id = ?').run(`The mockup /files/pic${i}`, taskId);
    ctx.tasks.changed(taskId);
    await page.waitForTimeout(1500);
    assert.equal(await reply.locator('.rec-bar').isVisible(), true, 'the recording bar is still there after live updates');
    assert.equal(await reply.evaluate((f) => f.classList.contains('recording')), true);
    await shot('1-recording-after-updates');
    const sent1 = Date.now();
    await tap(reply.locator('.send'));
    await until(async () => /^Question 2 of 3/.test(await prog()), 5000, 'on to question 2');
    assert.ok(Date.now() - sent1 < 5000);
    assert.match(answerOf(1), /^\[Attached files\]\n- voice-note-\d{6}\.webm/);
    await shot('2-question-2');

    // 2. Question 2: record and stop (kept in the box, not sent), then the page reloads (a release,
    //    a refresh). The note is still in the box and goes with Send.
    await tap(reply.locator('.mic'));
    await reply.locator('.rec-bar').waitFor();
    await page.waitForTimeout(2500);
    await tap(reply.locator('.rec-stop'));
    await reply.locator('.chip-voice').waitFor();
    await page.reload();
    await page.locator('form.qreply .chip-voice').waitFor({ timeout: 5000 });
    assert.match(await page.locator('form.qreply .chip-voice .chip-name').textContent(), /^Voice note · 0:0[2-4]$/);
    await shot('3-kept-after-reload');
    await tap(page.locator('form.qreply .send'));
    await until(async () => /^Question 3 of 3/.test(await prog()), 5000, 'on to question 3');
    assert.match(answerOf(2), /^\[Attached files\]\n- voice-note-\d{6}\.webm/);
    assert.equal(await page.locator('form.qreply .chip-voice').count(), 0, 'the box is empty once sent');

    // 3. Last question tapped; once typed up, every note's words have reached the session.
    await page.waitForTimeout(1000);
    await tap(page.locator('form.answer.q button', { hasText: 'Approve' }));
    await until(() => ctx.adapter.runs.some((r) => JSON.stringify(r.input).includes(`Build ${sc.name}`) || JSON.stringify(r.input).includes('Three decisions')), 10000, 'the answers go to the session');
    const sessionText = () => [...ctx.adapter.runs.map((r) => JSON.stringify(r.input)), ...ctx.db.prepare('SELECT text FROM queued WHERE task_id = ?').all(taskId).map((q) => JSON.stringify(q.text))].join('\n');
    await until(() => [1, 2].every((n) => /Voice answer number \d+/.test(answerOf(n))), 15000, 'both answers get their words');
    for (const n of [1, 2]) {
      const words = answerOf(n).match(/Voice answer number \d+/)[0];
      await until(() => sessionText().includes(words), 10000, `question ${n}'s words reach the session`);
    }
    assert.equal(ctx.db.prepare("SELECT COUNT(*) n FROM files WHERE name LIKE 'voice-note-%' AND task_id IS NULL").get().n, 0, 'no note left attached to nothing');
    assert.deepEqual(errors, []);
    await c.close();
  }
});
