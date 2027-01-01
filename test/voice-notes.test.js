import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createFiles, kindOf } from '../src/files.js';
import { createTranscriber } from '../src/transcribe.js';
import { createApp } from '../src/server.js';
import { askBox, filesHtml } from '../src/views.js';
import { getTask as getTaskRow } from '../src/db.js';
import { quiet, setup, until } from './helpers.js';

// A stand-in for the app's own speech service (transcribe/server.py): answers like it does.
async function fakeService(t, answer) {
  const seen = [];
  const s = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const u = new URL(req.url, 'http://x');
      seen.push({ path: u.pathname, auth: req.headers.authorization, type: req.headers['content-type'], language: u.searchParams.get('language'), prompt: u.searchParams.get('prompt'), bytes: Buffer.concat(chunks).length });
      const [code, body, delay = 0] = await answer(seen.length);
      setTimeout(() => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      }, delay).unref(); // a slow answer never holds the test open
    });
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  t.after(() => {
    s.closeAllConnections();
    s.close();
  });
  return { url: `http://127.0.0.1:${s.address().port}`, seen };
}

const noPrep = async () => null;
const audio = Buffer.alloc(3000, 7);
const save = (files, name = 'voice-note-193204.webm', mime = 'audio/webm') => files.saveUpload({ name, mime, stream: Readable.from([audio]), taskId: null });

test('a browser recording is audio even though it is a .webm file; a video stays a video', () => {
  assert.equal(kindOf('voice-note-120000.webm', 'audio/webm'), 'audio');
  assert.equal(kindOf('voice-note-120000.m4a', 'audio/mp4'), 'audio');
  assert.equal(kindOf('clip.webm', 'video/webm'), 'video');
  assert.equal(kindOf('clip.webm'), 'video');
});

test('an audio upload is typed up by the speech service, and the words go to the assistant with it', async (t) => {
  const svc = await fakeService(t, () => [200, { text: '  The purple giraffe\n ordered  pineapples. ', duration: 7.6 }, 80]);
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const transcriber = createTranscriber({ db: ctx.db, url: svc.url, token: 'tok', language: 'en', words: 'TechTeamUp, Max', log: quiet, prepare: noPrep });
  const files = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-v-')), transcriber, log: quiet });
  const f = await save(files);
  assert.equal(f.kind, 'audio');
  assert.equal(files.row(f.id).transcript_status, 'pending');
  // Sent straight away: the message waits for the words rather than going without them.
  const att = await files.attachments([f.id], 'https://app.test');
  assert.equal(files.row(f.id).transcript_status, 'done');
  assert.match(att.text, /- voice-note-193204\.webm \(audio\/webm, 3 KB\): https:\/\/app\.test\/files\/[a-z0-9]+ \(GET with your TechTeamUp MCP Bearer token\)\n {2}Voice note, typed up by TechTeamUp's own Whisper \(take it as the owner's words\): "The purple giraffe ordered pineapples\."/);
  assert.deepEqual(att.images, []);
  assert.equal(svc.seen.length, 1);
  assert.deepEqual({ ...svc.seen[0], bytes: undefined }, { path: '/transcribe', auth: 'Bearer tok', type: 'audio/webm', language: 'en', prompt: 'TechTeamUp, Max', bytes: undefined });
  assert.equal(svc.seen[0].bytes, audio.length);
});

test('a note the service cannot read says so; a service that is down is tried again, then reported', async (t) => {
  const svc = await fakeService(t, () => [422, { error: "couldn't read the recording: InvalidDataError" }]);
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const transcriber = createTranscriber({ db: ctx.db, url: svc.url, token: 'tok', log: quiet, prepare: noPrep, retryMs: 1 });
  const files = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-v-')), transcriber, log: quiet });
  const bad = await save(files);
  const att = await files.attachments([bad.id], '');
  assert.equal(svc.seen.length, 1, 'a refusal is final, not retried');
  assert.match(att.text, /Voice note: it could not be typed up \(couldn't read the recording: InvalidDataError\)\. Listen to it at the link above\./);

  // Nothing listening: tried again for the retry window (ten minutes live), then the reason in plain words.
  const dead = http.createServer();
  await new Promise((r) => dead.listen(0, '127.0.0.1', r));
  const port = dead.address().port;
  await new Promise((r) => dead.close(r));
  const t2 = createTranscriber({ db: ctx.db, url: `http://127.0.0.1:${port}`, token: 'tok', log: quiet, prepare: noPrep, retryMs: 1, retryForMs: 100 });
  const files2 = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-v-')), transcriber: t2, log: quiet });
  const f = await save(files2);
  await files2.attachments([f.id], '');
  const row = files2.row(f.id);
  assert.equal(row.transcript_status, 'failed');
  assert.equal(row.transcript_error, 'the speech service is not running');
});

for (const when of ['its length is written in', 'a try', 'between tries']) {
  test(`a note removed (${when}) ends quietly at once, and the next one starts`, async (t) => {
    const ctx = setup();
    t.after(() => ctx.tasks.stop());
    const svc = await fakeService(t, (n) => (n > 1 || when.startsWith('its') ? [200, { text: 'The next one' }] : when === 'a try' ? [200, { text: 'Removed' }, 60_000] : [503, { error: 'busy' }]));
    const logged = [];
    const log = { log: (m) => logged.push(m), error: (m) => logged.push(`ERROR ${m}`) };
    let inPrepare;
    const reached = new Promise((r) => (inPrepare = r));
    let go;
    const held = new Promise((r) => (go = r));
    // Like tidy(): it ends by writing the recording again.
    const prepare = async (f) => {
      if (!when.startsWith('its') || ctx.first !== undefined) return null;
      ctx.first = f.id;
      inPrepare();
      await held;
      fs.writeFileSync(f.path, audio);
      return 2;
    };
    const transcriber = createTranscriber({ db: ctx.db, url: svc.url, token: 'tok', log, prepare, retryMs: 60_000 });
    const files = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-v-')), transcriber, log });
    const first = await save(files);
    const file = files.row(first.id).path;
    const next = await save(files);
    if (when.startsWith('its')) await reached;
    else if (when === 'a try') await until(() => svc.seen.length);
    else await until(() => logged.some((m) => /trying again/.test(m)));
    const at = Date.now();
    assert.ok(files.discard(first.id));
    await until(() => !fs.existsSync(file));
    go();
    await until(() => files.row(next.id).transcript_status === 'done', 15_000);
    assert.ok(Date.now() - at < 15_000, when);
    assert.equal(files.row(next.id).transcript, 'The next one');
    assert.deepEqual(logged.filter((m) => m.startsWith('ERROR') || (m.includes(first.id) && !/busy; trying again/.test(m))), [], when);
    assert.equal(fs.existsSync(file), false, `the recording stays deleted (${when})`);
  });
}

test('without a speech service a voice note is kept and sent as audio, and the assistant is told it was not typed up', async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const transcriber = createTranscriber({ db: ctx.db, log: quiet, prepare: noPrep });
  const files = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-v-')), transcriber, log: quiet });
  const f = await save(files);
  assert.equal(files.row(f.id).transcript_status, 'off');
  const att = await files.attachments([f.id], '');
  assert.match(att.text, /Voice note: not typed up, as no speech-to-text service is connected in this workspace\. Listen to it at the link above\./);
  // A photo is never sent for typing up.
  const svc = await fakeService(t, () => [200, { text: 'x' }]);
  const on = createTranscriber({ db: ctx.db, url: svc.url, token: 'tok', log: quiet, prepare: noPrep });
  const files2 = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-v-')), transcriber: on, log: quiet });
  const img = await save(files2, 'pasted-1.png', 'image/png');
  assert.equal(files2.row(img.id).transcript_status, null);
  assert.equal(svc.seen.length, 0);
});

test('notes still being typed up when the app stopped are typed up at start', async (t) => {
  const svc = await fakeService(t, () => [200, { text: 'Back again.' }]);
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const off = createTranscriber({ db: ctx.db, log: quiet, prepare: noPrep });
  const files = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-v-')), transcriber: off, log: quiet });
  const f = await save(files);
  ctx.db.prepare("UPDATE files SET transcript_status = 'pending' WHERE id = ?").run(f.id);
  const changed = [];
  const after = createTranscriber({ db: ctx.db, url: svc.url, token: 'tok', log: quiet, prepare: noPrep });
  after.onChange = (id) => changed.push(id);
  ctx.db.prepare('UPDATE files SET task_id = 1 WHERE id = ?').run(f.id);
  assert.equal(after.resume(), 1);
  await until(() => files.row(f.id).transcript_status === 'done');
  assert.equal(files.row(f.id).transcript, 'Back again.');
  assert.deepEqual(changed, [1], 'the task page is told so the words show');
});

test('a browser recording gets its length written in (players can show and seek it)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-v-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const raw = path.join(dir, 'raw.webm');
  // Recorded the way MediaRecorder writes it: a live stream with no length in its header.
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:a', 'libopus', '-live', '1', '-f', 'webm', raw]);
  const svc = await fakeService(t, () => [200, { text: '' }]);
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const transcriber = createTranscriber({ db: ctx.db, url: svc.url, token: 'tok', log: quiet });
  const files = createFiles({ db: ctx.db, dir, transcriber, log: quiet });
  const f = await files.saveUpload({ name: 'voice-note-1.webm', mime: 'audio/webm', stream: fs.createReadStream(raw), taskId: null });
  const att = await files.attachments([f.id], '');
  const row = files.row(f.id);
  assert.ok(Math.abs(row.duration - 3) < 0.2, `duration ${row.duration}`);
  assert.match(att.text, /, 0:03\): /);
  assert.match(att.text, /Voice note: no words were heard in it\./);
});

test('the microphone is in every message box, and a sent voice note shows its words under the player', async (t) => {
  assert.match(askBox(), /<button type="button" class="mic" aria-label="Record a voice note"/);
  const svc = await fakeService(t, () => [200, { text: 'Please check the <b>stand</b> prices.' }]);
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const transcriber = createTranscriber({ db: ctx.db, url: svc.url, token: 'tok', log: quiet, prepare: noPrep });
  const files = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-v-')), transcriber, log: quiet });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, files, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  await ctx.tasks.create({ brand: 'SC', project: 'Content', title: 'Prices', brief: 'b', start: false });
  const page = await (await fetch(`${base}/t/SC-1`)).text();
  assert.match(page, /<form class="composer"[\s\S]*?class="mic"[\s\S]*?class="send"[\s\S]*?<\/form>/);

  // Recorded, uploaded, sent with no words typed: the assistant gets the note and what was said.
  const up = await (await fetch(`${base}/t/SC-1/upload?name=voice-note-101500.webm`, { method: 'PUT', headers: { 'Content-Type': 'audio/webm' }, body: audio })).json();
  assert.equal(up.kind, 'audio');
  const sent = await fetch(`${base}/t/SC-1/message`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ text: '', files: [up.id] }) });
  assert.equal(sent.status, 200);
  const input = ctx.adapter.runs.at(-1).input;
  assert.equal(typeof input, 'string');
  assert.match(input, /^\[Attached files\]\n- voice-note-101500\.webm \(audio\/webm, 3 KB\): \/files\/[a-z0-9]+ .*\n {2}Voice note, typed up by TechTeamUp's own Whisper \(take it as the owner's words\): "Please check the <b>stand<\/b> prices\."$/);

  // In the thread: a Voice note card with a player and the words (escaped), not the file name.
  ctx.adapter.messagesBySession[getTaskRow(ctx.db, 'SC-1').session_id] = [{ role: 'user', content: input }];
  const after = await (await fetch(`${base}/t/SC-1`)).text();
  const card = after.match(/<div class="fcard fvoice"[\s\S]*?<\/div>/)?.[0] || '';
  assert.match(card, /<span class="fname">Voice note<\/span><\/span><audio controls preload="metadata" src="\/files\/[a-z0-9]+"><\/audio><span class="ftext">Please check the &lt;b&gt;stand&lt;\/b&gt; prices\.<\/span>/);
  assert.doesNotMatch(after, /\[Attached files\]/);
  assert.doesNotMatch(card, /voice-note-101500/);
});

test('a voice note card says when its words are still coming or could not be had', () => {
  const html = (d) => filesHtml([{ type: 'upload', id: d.id }], () => d);
  assert.match(html({ id: 'a1', kind: 'audio', name: 'voice-note-1.webm', tstatus: 'pending', duration: 75 }), /Voice note · 1:15<\/span>[\s\S]*Typing it up…/);
  assert.match(html({ id: 'a2', kind: 'audio', name: 'voice-note-1.webm', tstatus: 'failed' }), /It couldn’t be typed up\./);
  // An attached music file keeps its name and gets no words line.
  const music = html({ id: 'a3', kind: 'audio', name: 'jingle.mp3' });
  assert.match(music, /<span class="fname">jingle\.mp3<\/span>/);
  assert.doesNotMatch(music, /ftext/);
});
