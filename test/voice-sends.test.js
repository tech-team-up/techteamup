import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createFiles } from '../src/files.js';
import { createTranscriber } from '../src/transcribe.js';
import { createVoiceSends } from '../src/voicesend.js';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { quiet, setup, until } from './helpers.js';

// A message with a voice note is written down the moment it arrives and the page answered
// at once; it goes to the task when Whisper has typed the note up. A release restart, the phone
// dropping its connection or a retry of the same send never loses or doubles it.

// A stand-in speech service whose answers the test releases one by one (Whisper takes ~1/3 of a note).
async function slowService(t) {
  const waiting = [];
  let up = true;
  const s = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (!up) return res.socket.destroy();
      waiting.push((text) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ text }));
      });
    });
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  t.after(() => {
    s.closeAllConnections();
    s.close();
  });
  return {
    url: `http://127.0.0.1:${s.address().port}`,
    waiting,
    down: () => (up = false),
    upAgain: () => (up = true),
    answer: async (text) => {
      await until(() => waiting.length > 0, 5000);
      waiting.shift()(text);
    },
  };
}

const noPrep = async () => null;
const audio = Buffer.alloc(3000, 7);

async function world(t, { svcUrl, retryMs = 5 } = {}) {
  const ctx = setup();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-vs-'));
  const make = () => {
    const transcriber = createTranscriber({ db: ctx.db, url: svcUrl, token: 'tok', log: quiet, prepare: noPrep, retryMs, retryForMs: 2000 });
    const files = createFiles({ db: ctx.db, dir, transcriber, log: quiet });
    const voiceSends = createVoiceSends({ db: ctx.db, tasks: ctx.tasks, files, baseUrl: 'https://app.test', log: quiet, retryMs: 5 });
    transcriber.onChange = (taskId, fileId) => fileId && voiceSends.typed(fileId);
    return { transcriber, files, voiceSends };
  };
  const parts = make();
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, files: parts.files, voiceSends: parts.voiceSends, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    parts.voiceSends.stop();
    parts.transcriber.stop();
    server.closeAllConnections();
    server.close();
    ctx.tasks.stop();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  await ctx.tasks.create({ brand: 'SC', project: 'Content', title: 'Prices', brief: 'b', start: false });
  const upload = async () => (await fetch(`${base}/t/SC-1/upload?name=voice-note-101500.webm&seconds=62`, { method: 'PUT', headers: { 'Content-Type': 'audio/webm' }, body: audio })).json();
  const send = (body) => fetch(`${base}/t/SC-1/message`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
  return { ...ctx, ...parts, base, upload, send, make, dir };
}
const inputs = (adapter) => adapter.runs.map((r) => (typeof r.input === 'string' ? r.input : r.input[0].content[0].text));

test('a message with a voice note is answered at once, shows as sent, and goes with the words when they are ready', async (t) => {
  const svc = await slowService(t);
  const w = await world(t, { svcUrl: svc.url });
  const up = await w.upload();
  const t0 = Date.now();
  const r = await w.send({ text: 'About the prices', files: [up.id], receipt: 'aaaaaaaa-1111' });
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.held, true);
  assert.ok(Date.now() - t0 < 10_000, 'the page is not kept waiting for Whisper (it never answers until released below)');
  assert.match(d.queue, /class="t-owner pending held"[\s\S]*Sent[\s\S]*typing up the voice note[\s\S]*About the prices[\s\S]*<audio controls/);
  assert.equal(w.adapter.runs.length, 0, 'not sent to the assistant before its words');
  // The page shows it too (a reload, another device).
  assert.match(await (await fetch(`${w.base}/t/SC-1`)).text(), /data-part="queue"><li class="t-owner pending held"/);
  // The same send again (the phone lost the answer and tried again): still one.
  assert.equal((await (await w.send({ text: 'About the prices', files: [up.id], receipt: 'aaaaaaaa-1111' })).json()).held, true);
  await svc.answer('Check the stand prices against Ultima.');
  await until(() => w.adapter.runs.length === 1, 5000);
  assert.match(inputs(w.adapter)[0], /^About the prices\n\n\[Attached files\]\n- voice-note-101500\.webm [^\n]*\n {2}Voice note, typed up by TechTeamUp's own Whisper \(take it as the owner's words\): "Check the stand prices against Ultima\."$/);
  await w.voiceSends.idle();
  assert.equal(w.voiceSends.forTask(getTask(w.db, 'SC-1').id).length, 0, 'gone from the queue once sent');
  await new Promise((ok) => setTimeout(ok, 100));
  assert.equal(w.adapter.runs.length, 1, 'sent once');
});

test('a message sent after a held one waits behind it, so the assistant gets them in order', async (t) => {
  const svc = await slowService(t);
  const w = await world(t, { svcUrl: svc.url });
  const up = await w.upload();
  await w.send({ text: 'First, with a note', files: [up.id], receipt: 'bbbbbbbb-1' });
  const second = await (await w.send({ text: 'Second, typed', files: [], receipt: 'bbbbbbbb-2' })).json();
  assert.equal(second.held, true, 'waits behind the note');
  await svc.answer('the words');
  await until(() => inputs(w.adapter).join('\n').includes('Second, typed') || w.db.prepare('SELECT COUNT(*) n FROM queued').get().n > 0, 5000);
  await w.voiceSends.idle();
  const all = inputs(w.adapter).join('\n----\n') + w.db.prepare('SELECT text FROM queued ORDER BY id').all().map((q) => `\n----\n${q.text}`).join('');
  assert.ok(all.indexOf('First, with a note') < all.indexOf('Second, typed'), all);
});

test('a restart while the note is being typed up: the held message is sent after it, once', async (t) => {
  const svc = await slowService(t);
  const w = await world(t, { svcUrl: svc.url });
  const up = await w.upload();
  await w.send({ text: 'Survive the release', files: [up.id], receipt: 'cccccccc-1' });
  // The app stops (a release): the old process's work ends with nothing sent.
  w.voiceSends.stop();
  w.transcriber.stop();
  svc.waiting.length = 0;
  assert.equal(w.adapter.runs.length, 0);
  // The new process: notes being typed up are typed up again, held messages are sent.
  const next = w.make();
  assert.equal(next.transcriber.resume(), 1);
  assert.equal(await next.voiceSends.recover(), 1);
  t.after(() => {
    next.voiceSends.stop();
    next.transcriber.stop();
  });
  await svc.answer('Words after the restart.');
  await until(() => w.adapter.runs.length === 1, 5000);
  assert.match(inputs(w.adapter)[0], /Survive the release[\s\S]*"Words after the restart\."/);
  await next.voiceSends.idle();
  assert.equal(await next.voiceSends.recover(), 0);
  assert.equal(w.adapter.runs.length, 1);
});

test('a note that cannot be typed up still goes, with the recording to listen to; the speech service down for a while is waited out', async (t) => {
  const svc = await slowService(t);
  svc.down();
  const w = await world(t, { svcUrl: svc.url, retryMs: 20 });
  const up = await w.upload();
  await w.send({ text: '', files: [up.id], receipt: 'dddddddd-1' });
  await new Promise((ok) => setTimeout(ok, 150));
  svc.upAgain();
  await svc.answer('Back up in time.');
  await until(() => w.adapter.runs.length === 1, 5000);
  assert.match(inputs(w.adapter)[0], /"Back up in time\."/);

  // Down past the retry window: the message goes with the audio link and the reason.
  svc.down();
  const up2 = await w.upload();
  w.adapter.runs.forEach((x) => (w.adapter.status[x.id] = { status: 'completed' }));
  await w.send({ text: 'Second note', files: [up2.id], receipt: 'dddddddd-2' });
  await until(() => inputs(w.adapter).join('\n').includes('Second note') || w.db.prepare('SELECT COUNT(*) n FROM queued').get().n > 0, 8000);
  const all = inputs(w.adapter).join('\n') + w.db.prepare('SELECT text FROM queued').all().map((q) => q.text).join('\n');
  assert.match(all, /Second note[\s\S]*files\/[a-z0-9]+ \(GET with your TechTeamUp MCP Bearer token\)\n {2}Voice note: it could not be typed up \([^)]+\)\. Listen to it at the link above\./);
});

test('the words still being typed up when the wait runs out follow on their own', async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  await ctx.tasks.create({ brand: 'SC', project: 'Content', title: 'Prices', brief: 'b', start: false });
  const row = { id: 'n1', kind: 'audio', source: 'upload', name: 'voice-note-1.webm', mime: 'audio/webm', size: 3000, transcript_status: 'pending' };
  let line = '- voice-note-1.webm: https://app.test/files/n1 (GET with your TechTeamUp MCP Bearer token)\n  Voice note: still being typed up.';
  const files = {
    row: () => row,
    transcriber: { wait: async () => {} }, // the wait ran out
    attachments: async () => ({ text: `[Attached files]\n${line}`, images: [] }),
    lineFor: () => line,
  };
  const vs = createVoiceSends({ db: ctx.db, tasks: ctx.tasks, files, log: quiet });
  t.after(() => vs.stop());
  vs.hold({ id: 'eeeeeeee-1', taskId: getTask(ctx.db, 'SC-1').id, text: 'Long one', ids: ['n1'] });
  await vs.idle();
  await until(() => ctx.adapter.runs.length === 1, 3000);
  row.transcript_status = 'done';
  line = '- voice-note-1.webm: https://app.test/files/n1 (GET with your TechTeamUp MCP Bearer token)\n  Voice note, typed up by TechTeamUp\'s own Whisper (take it as the owner\'s words): "The late words."';
  ctx.adapter.runs.forEach((x) => (ctx.adapter.status[x.id] = { status: 'completed' }));
  assert.equal(await vs.typed('n1'), 1);
  assert.equal(await vs.typed('n1'), 0, 'once');
  await until(() => ctx.adapter.runs.length === 2 || ctx.db.prepare('SELECT COUNT(*) n FROM queued').get().n > 0, 3000);
  const all = ctx.adapter.runs.map((r) => (typeof r.input === 'string' ? r.input : r.input[0].content[0].text)).join('\n') + ctx.db.prepare('SELECT text FROM queued').all().map((q) => q.text).join('\n');
  assert.match(all, /A voice note the owner sent was still being typed up when it came to you\. It is:\n- voice-note-1\.webm[^\n]*\n {2}Voice note, typed up [^\n]*"The late words\."/);
});
