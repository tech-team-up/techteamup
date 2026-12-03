import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createConnections, SERVICES, transcribeProvider } from '../src/connections.js';
import { createSecretBox } from '../src/secretbox.js';
import { createFiles } from '../src/files.js';
import { createTranscriber } from '../src/transcribe.js';
import { describeHost, fits, hostCapability } from '../src/capability.js';
import { connectionsPage, filesHtml, layout, setCalls, taskTop } from '../src/views.js';
import { quiet, setup } from './helpers.js';

// Optional extras: voice notes typed up by the speech-to-text service of the install's choice (its
// own Whisper, an OpenAI-style hosted API or Deepgram), voice calls that show before they are set up,
// and what this server can run.

const box = () => createSecretBox(crypto.randomBytes(32));
const noPrep = async () => null;
const audio = Buffer.alloc(3000, 7);
const save = (files, name = 'voice-note-193204.webm', mime = 'audio/webm') => files.saveUpload({ name, mime, stream: Readable.from([audio]), taskId: null });

// A hosted speech-to-text service: answers like OpenAI's transcription API or Deepgram's, and keeps
// what it was sent (the multipart form read back with the platform's own parser).
async function hosted(t, answer) {
  const seen = [];
  const s = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      const u = new URL(req.url, 'http://x');
      const got = { path: u.pathname, query: u.searchParams, auth: req.headers.authorization, type: req.headers['content-type'], bytes: body.length };
      if (String(req.headers['content-type']).startsWith('multipart/form-data')) {
        const form = await new Request('http://x', { method: 'POST', headers: { 'content-type': req.headers['content-type'] }, body }).formData();
        const file = form.get('file');
        got.form = { model: form.get('model'), language: form.get('language'), prompt: form.get('prompt'), response_format: form.get('response_format'), file: { name: file.name, type: file.type, size: file.size } };
      }
      seen.push(got);
      const [code, out] = answer(got);
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  t.after(() => {
    s.closeAllConnections();
    s.close();
  });
  return { url: `http://127.0.0.1:${s.address().port}`, host: `127.0.0.1:${s.address().port}`, seen };
}

test('an OpenAI-style hosted service types a note up from a multipart upload with your key, and the assistant is told who typed it', async (t) => {
  const svc = await hosted(t, () => [200, { text: ' Order seventeen\n pineapples. ' }]);
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const cfg = { provider: 'openai', api_url: `${svc.url}/v1`, api_key: 'sk-test', model: 'whisper-large-v3-turbo', language: 'en', words: 'TechTeamUp, Max' };
  const transcriber = createTranscriber({ db: ctx.db, settings: () => cfg, log: quiet, prepare: noPrep });
  const files = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-x-')), transcriber, log: quiet });
  const f = await save(files);
  const att = await files.attachments([f.id], 'https://app.test');
  const row = files.row(f.id);
  assert.equal(row.transcript_status, 'done');
  assert.equal(row.transcript, 'Order seventeen pineapples.');
  assert.equal(row.transcript_by, `${svc.host} speech-to-text`);
  assert.match(att.text, new RegExp(`Voice note, typed up by ${svc.host.replace('.', '\\.')} speech-to-text \\(take it as the owner's words\\): "Order seventeen pineapples\\."`));
  assert.equal(svc.seen.length, 1);
  const got = svc.seen[0];
  assert.equal(got.path, '/v1/audio/transcriptions');
  assert.equal(got.auth, 'Bearer sk-test');
  assert.deepEqual(got.form, { model: 'whisper-large-v3-turbo', language: 'en', prompt: 'TechTeamUp, Max', response_format: 'json', file: { name: path.basename(row.path), type: 'audio/webm', size: audio.length } });
  assert.match(got.form.file.name, /\.webm$/, 'the file name keeps its extension: hosted services tell the format by it');
});

test('Deepgram types a note up from the raw recording with your key, its key terms and language', async (t) => {
  const svc = await hosted(t, () => [200, { results: { channels: [{ alternatives: [{ transcript: 'Call the Harbour Coffee team.' }] }] } }]);
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const cfg = { provider: 'deepgram', dg_url: svc.url, dg_key: 'dg-test', language: 'en', words: 'Harbour Coffee, Max\nBricks' };
  const transcriber = createTranscriber({ db: ctx.db, settings: () => cfg, log: quiet, prepare: noPrep });
  const files = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-x-')), transcriber, log: quiet });
  const f = await save(files);
  const att = await files.attachments([f.id], '');
  assert.equal(files.row(f.id).transcript, 'Call the Harbour Coffee team.');
  assert.match(att.text, /typed up by Deepgram speech-to-text/);
  const got = svc.seen[0];
  assert.equal(got.path, '/v1/listen');
  assert.equal(got.auth, 'Token dg-test');
  assert.equal(got.type, 'audio/webm');
  assert.equal(got.bytes, audio.length);
  assert.equal(got.query.get('model'), 'nova-3');
  assert.equal(got.query.get('language'), 'en');
  assert.deepEqual(got.query.getAll('keyterm'), ['Harbour Coffee', 'Max', 'Bricks']);
});

test('a hosted service refusing the key fails the note at once with its reason; the note still goes as audio', async (t) => {
  const svc = await hosted(t, () => [401, { error: { message: 'Incorrect API key provided' } }]);
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const transcriber = createTranscriber({ db: ctx.db, settings: () => ({ provider: 'openai', api_url: svc.url, api_key: 'bad' }), log: quiet, prepare: noPrep, retryMs: 5 });
  const files = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-x-')), transcriber, log: quiet });
  const f = await save(files);
  const att = await files.attachments([f.id], '');
  assert.equal(svc.seen.length, 1, 'not tried again: a wrong key stays wrong');
  assert.equal(files.row(f.id).transcript_status, 'failed');
  assert.match(att.text, /could not be typed up \(Incorrect API key provided\)\. Listen to it at the link above\./);
});

test('Voice notes typed up: each choice keeps its own fields, a key never carries to another service, and an old connection is the own Whisper', async () => {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    calls.push({ u, auth: opts.headers?.authorization });
    if (u.endsWith('/health')) return new Response('{"ok":true,"model":"large-v3-turbo"}', { status: 200 });
    if (u.includes('/transcribe')) return new Response('{"text":""}', { status: opts.headers?.authorization === 'Bearer tt' ? 200 : 401 });
    if (u.endsWith('/audio/transcriptions')) return new Response('{"text":""}', { status: opts.headers?.authorization === 'Bearer sk-good' ? 200 : 401 });
    if (u.includes('/v1/listen')) return new Response('{"results":{"channels":[{"alternatives":[{"transcript":""}]}]}}', { status: opts.headers?.authorization === 'Token dg-good' ? 200 : 403 });
    return new Response('', { status: 404 });
  };
  const { db } = setup();
  const c = createConnections({ db, box: box(), log: quiet, fetchImpl });
  const def = SERVICES.find((s) => s.key === 'transcribe');
  assert.deepEqual(def.fields.find((f) => f.name === 'provider').options.map(([k]) => k), ['local', 'openai', 'deepgram']);
  // Saved before there was a choice: the own Whisper service.
  assert.deepEqual(c.importEnv({ TRANSCRIBE_URL: 'http://127.0.0.1:3141', TRANSCRIBE_TOKEN: 'tt' }), ['transcribe']);
  assert.equal(transcribeProvider(c.config('transcribe')).key, 'local');
  // A hosted service, its key tested live; the Whisper service's address and token are not kept.
  await assert.rejects(c.connect('transcribe', { provider: 'openai', api_key: 'sk-bad' }), /api\.openai\.com is up but did not accept that key/);
  const ok = await c.connect('transcribe', { provider: 'openai', api_key: 'sk-good', url: 'http://127.0.0.1:3141', token: '' });
  assert.match(ok.message, /api\.openai\.com typed up a test recording with whisper-1/);
  assert.deepEqual(c.config('transcribe'), { provider: 'openai', api_url: 'https://api.openai.com/v1', model: 'whisper-1', language: 'en', words: '', api_key: 'sk-good' });
  assert.equal(calls.at(-1).u, 'https://api.openai.com/v1/audio/transcriptions');
  // Moving to Deepgram needs Deepgram's own key: the OpenAI key is never sent there.
  await assert.rejects(c.connect('transcribe', { provider: 'deepgram' }), /Deepgram API key is needed/);
  await assert.rejects(c.connect('transcribe', { provider: 'deepgram', dg_key: 'dg-bad' }), /Deepgram \(api\.deepgram\.com\) is up but did not accept that key/);
  await c.connect('transcribe', { provider: 'deepgram', dg_key: 'dg-good', dg_url: 'https://api.eu.deepgram.com' });
  assert.deepEqual(Object.keys(c.config('transcribe')).sort(), ['dg_key', 'dg_url', 'language', 'provider', 'words']);
  assert.ok(!calls.some((x) => x.u.includes('deepgram') && x.auth?.includes('sk-')), 'no OpenAI key went to Deepgram');
  // Changing the address with the key left blank: given again, never sent to the new address.
  await assert.rejects(c.connect('transcribe', { provider: 'deepgram', dg_url: 'https://api.deepgram.com', dg_key: '' }), /Deepgram API key is needed again/);
  await assert.rejects(c.connect('transcribe', { provider: 'whatever' }), /choose one of the options/);
  // Back to the own Whisper service.
  await c.connect('transcribe', { provider: 'local', url: 'http://127.0.0.1:3141', token: 'tt' });
  assert.equal(c.config('transcribe').dg_key, undefined);
  const view = c.view('transcribe');
  assert.match(view.docs, /^https:\/\/techteamup\.com\/docs\/settings-and-connections\/#voice-notes-typed-up$/);
  assert.doesNotMatch(JSON.stringify(view), /dg-good|sk-good/);
});

test('Voice calls: a voice service with no model to talk with fails its test and says what to give it', async () => {
  let access = 'none';
  const tok = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
  const fetchImpl = async (url) => (String(url).endsWith('/health') ? new Response(JSON.stringify({ ok: true, voice: 'pocket on cpu', hearing: 'stt small.en on cpu', model: 'claude-haiku-5-5', model_access: access }), { status: 200 }) : new Response('', { status: 426 }));
  const { db } = setup();
  const c = createConnections({ db, box: box(), log: quiet, fetchImpl });
  await assert.rejects(c.connect('voice', { url: 'http://127.0.0.1:3142', token: tok }), /has no model to talk with: give it a Claude login \(CLAUDE_CREDENTIALS\) or an ANTHROPIC_API_KEY/);
  access = 'an Anthropic API key';
  assert.match((await c.connect('voice', { url: 'http://127.0.0.1:3142', token: tok })).message, /Voice service up: voice pocket on cpu, hearing stt small\.en on cpu, model claude-haiku-5-5 through an Anthropic API key\./);
});

test('Call buttons show before calls are set up: dimmed, and a tap explains (admins get the way to set it up)', () => {
  const t = { ref: 'SC-1', title: 'Van', status: 'working', summary: '', tags: '[]' };
  const nav = { counts: { total: 0 }, tags: [], callRef: 'CHAT-0', role: 'admin', signedIn: false };
  setCalls(false);
  const admin = layout({ title: 'Task', page: 'task', nav, detail: taskTop(t, { running: false, options: [] }) });
  assert.match(admin, /class="icon-btn call-off" data-call data-call-off data-ref="CHAT-0"[^>]*aria-label="Call [^"]+ about all your work \(not set up yet\)"/);
  assert.match(admin, /class="call-btn call-off" data-call data-call-off /);
  assert.match(admin, /<dialog class="hold-dlg call-off-dlg" data-call-off-dlg[\s\S]*Voice calls aren't set up yet[\s\S]*href="\/admin\/connections#c-voice"[^>]*>Set up voice calls</);
  const member = layout({ title: 'Task', page: 'task', nav: { ...nav, callRef: null, role: 'member' }, detail: taskTop(t, { running: false, options: [] }) });
  assert.match(member, /<html lang="en"[^>]* data-member/);
  assert.match(member, /An admin can set it up in Admin settings, Connections\./);
  assert.doesNotMatch(member, /Set up voice calls/);
  assert.doesNotMatch(member, /about all your work/, 'members have no call about all the work');
  setCalls(true);
  const on = layout({ title: 'Task', page: 'task', nav, detail: taskTop(t, { running: false, options: [] }) });
  assert.doesNotMatch(on, /data-call-off/);
  setCalls(false);
});

test('Connections page: the speech-to-text choice shows only its own fields, and this server is described with what fits it', async () => {
  const { db } = setup();
  const c = createConnections({ db, box: box(), log: quiet });
  const html = connectionsPage({ list: c.list(), host: 'This server: 2 CPU threads, 2 GB memory, no NVIDIA GPU.', fit: fits({ threads: 2, memGb: 2, gpu: null }) });
  assert.match(html, /<select name="provider" id="transcribe-provider" data-choice><option value="local" selected>Your own Whisper \(on your server\)<\/option><option value="openai">Hosted, OpenAI-style API \(OpenAI, Groq and others\)<\/option><option value="deepgram">Hosted, Deepgram<\/option><\/select>/);
  assert.match(html, /<label class="set-field" for="transcribe-url" data-when="provider" data-when-values="local">/);
  assert.match(html, /<label class="set-field" for="transcribe-api_key" data-when="provider" data-when-values="openai" hidden>API key<input name="api_key"[^>]* disabled/);
  assert.match(html, /This server: 2 CPU threads, 2 GB memory, no NVIDIA GPU\. This server is small for Whisper: a hosted service is the better fit\./);
  assert.match(html, /This server: 2 CPU threads, 2 GB memory, no NVIDIA GPU\. No GPU here: give the voice service Deepgram and ElevenLabs keys/);
  assert.match(html, /href="https:\/\/techteamup\.com\/docs\/settings-and-connections\/#voice-calls"[^>]*>How to set it up</);
  assert.equal((html.match(/svc-host/g) || []).length, 2, 'only the cards of services run on your own server');
});

test('what fits a server: by its threads, memory and GPU, the same rule the Whisper service picks its model by', async () => {
  assert.match(fits({ threads: 56, memGb: 64, gpu: { name: 'NVIDIA GeForce GTX 1060 3GB', gb: 3 } }).transcribe, /suits this server/);
  assert.match(fits({ threads: 56, memGb: 64, gpu: { name: 'x', gb: 3 } }).voice, /on this GPU/);
  assert.match(fits({ threads: 8, memGb: 8, gpu: null }).transcribe, /smaller model/);
  assert.match(fits({ threads: 4, memGb: 4, gpu: null }).transcribe, /smaller model/);
  assert.match(fits({ threads: 2, memGb: 2, gpu: null }).transcribe, /hosted service is the better fit/);
  assert.match(fits({ threads: 8, memGb: 16, gpu: null, apple: true }).transcribe, /suits this server/);
  assert.equal(describeHost({ threads: 16, memGb: 32, gpu: { name: 'NVIDIA RTX 4090', gb: 24 } }), 'This server: 16 CPU threads, 32 GB memory, GPU NVIDIA RTX 4090 (24 GB).');
  assert.equal(describeHost({ threads: 56, memGb: 63, gpu: { name: 'NVIDIA GeForce GTX 1060 3GB', gb: 3 } }), 'This server: 56 CPU threads, 63 GB memory, GPU NVIDIA GeForce GTX 1060 3GB.');
  assert.equal(describeHost({ threads: 2, memGb: 1, gpu: null }), 'This server: 2 CPU threads, 1 GB memory, no NVIDIA GPU.');
  // No nvidia-smi: no GPU; one that answers: its name and memory.
  const none = await hostCapability({ run: (cmd, args, opts, cb) => cb(new Error('ENOENT')) });
  assert.equal(none.gpu, null);
  assert.ok(none.threads >= 1 && none.memGb >= 0);
  const gpu = await hostCapability({ run: (cmd, args, opts, cb) => cb(null, 'NVIDIA GeForce GTX 1060 3GB, 3072\n') });
  assert.deepEqual(gpu.gpu, { name: 'NVIDIA GeForce GTX 1060 3GB', gb: 3 });
});

test('a voice note not typed up says why under it, with the way to set it up for admins only', () => {
  const html = filesHtml([{ type: 'upload', id: 7 }], () => ({ id: 7, kind: 'audio', name: 'voice-note-120000.webm', tstatus: 'off' }));
  assert.match(html, /Not typed up: no speech-to-text is connected, so [^<]+ has the recording to listen to\. <a class="admin-only" href="\/admin\/connections#c-transcribe">Set up voice notes typed up<\/a>/);
});
