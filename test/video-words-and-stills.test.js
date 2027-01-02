// A screen recording sent to a task: what is said in it is typed up, and its stills open for whoever may open the video.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createFiles } from '../src/files.js';
import { createTranscriber } from '../src/transcribe.js';
import { createApp } from '../src/server.js';
import { quiet, setup } from './helpers.js';

const tmp = (n) => fs.mkdtempSync(path.join(os.tmpdir(), n));
function film(dir, name, { sound = true, seconds = 12, flags = '+frag_keyframe+empty_moov' } = {}) {
  const to = path.join(dir, name);
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', `testsrc=size=320x200:rate=10:duration=${seconds}`, ...(sound ? ['-f', 'lavfi', '-i', `sine=frequency=300:duration=${seconds}`] : []), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', ...(sound ? ['-c:a', 'aac'] : []), '-movflags', flags, to]);
  return to;
}
async function speech(t) {
  const seen = [];
  const s = http.createServer((req, res) => {
    const c = [];
    req.on('data', (x) => c.push(x));
    req.on('end', () => {
      seen.push({ type: req.headers['content-type'], bytes: Buffer.concat(c) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: 'Make the filters stand out.', duration: 12 }));
    });
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  t.after(() => { s.closeAllConnections(); s.close(); });
  return { url: `http://127.0.0.1:${s.address().port}`, seen };
}
async function rig(t) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const svc = await speech(t);
  const dir = tmp('ttu-film-');
  const files = createFiles({ db: ctx.db, dir, transcriber: createTranscriber({ db: ctx.db, url: svc.url, token: 'tok', log: quiet }), log: quiet });
  const put = (p) => files.saveUpload({ name: path.basename(p), mime: 'video/mp4', stream: fs.createReadStream(p), taskId: null });
  return { ctx, svc, dir, files, put };
}

test('a recording with sound is typed up from its sound alone, can be wound back, and its stills go with it', async (t) => {
  const { svc, dir, files, put } = await rig(t);
  const f = await put(film(tmp('ttu-src-'), 'recording.mp4'));
  assert.equal(files.row(f.id).transcript_status, 'pending');
  const att = await files.attachments([f.id], 'https://app.test');
  assert.equal(svc.seen[0].type, 'audio/ogg');
  assert.equal(svc.seen[0].bytes.subarray(0, 4).toString(), 'OggS');
  const r = files.row(f.id);
  assert.ok(r.duration > 11 && r.duration < 13);
  assert.equal(r.size, fs.statSync(r.path).size);
  assert.ok(!fs.readFileSync(r.path).includes('moof'), 'in one piece');
  assert.match(att.text, /What is said in it, typed up by .*: "Make the filters stand out\."/);
  assert.match(att.text, /Stills from it: the same link with \/still\/1 to \/still\/3, one about every 4 seconds\./);
  assert.equal(att.images.length, 3);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'uploads')), [path.basename(r.path)], 'nothing left beside it');
  assert.equal(await files.still(r, 0), null);
  assert.equal(await files.still(r, 4), null);
  assert.ok(await files.still(r, 3));
  files.remove(f.id);
  await new Promise((d) => setTimeout(d, 100));
  assert.deepEqual(fs.readdirSync(path.join(dir, 'pages')), []);
});

test('a silent recording is no failure, and a broken one says so', async (t) => {
  const { svc, files, put } = await rig(t);
  const src = tmp('ttu-src-');
  const a = await put(film(src, 'quiet.mp4', { sound: false }));
  const att = await files.attachments([a.id], 'https://app.test');
  assert.equal(files.row(a.id).transcript_status, null);
  assert.doesNotMatch(att.text, /typed up/);
  assert.match(att.text, /still\/1/);
  fs.writeFileSync(path.join(src, 'broken.mp4'), 'not a film');
  const b = await put(path.join(src, 'broken.mp4'));
  const bad = await files.attachments([b.id], 'https://app.test');
  assert.equal(files.row(b.id).transcript_status, 'failed');
  assert.match(bad.text, /could not be typed up/);
  assert.equal(bad.images.length, 0);
  assert.equal(svc.seen.length, 0);
});

test('while Who gets what is on, a video is not typed up and nothing it shows or says goes with the words', async (t) => {
  const { ctx, svc, files, put } = await rig(t);
  const p = film(tmp('ttu-src-'), 'recording.mp4');
  const early = await put(p); // typed up before it was switched on
  await files.attachments([early.id], 'https://app.test');
  const on = ctx.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  on.run('teams_on', '1');
  on.run('knows_on', '1');
  const { knowsOn } = await import('../src/knows.js');
  assert.equal(knowsOn(ctx.db), true);
  const n = svc.seen.length;
  const f = await put(p);
  assert.equal(files.row(f.id).transcript_status, null);
  for (const id of [f.id, early.id]) {
    const att = await files.attachments([id], 'https://app.test');
    assert.equal(att.images.length, 0);
    assert.doesNotMatch(att.text, /filters|typed up/);
  }
  assert.equal(svc.seen.length, n);
});

test('switched on while a video waits its turn, its sound goes nowhere', async (t) => {
  const { ctx, svc, files, put } = await rig(t);
  const src = tmp('ttu-src-');
  const a = await put(film(src, 'first.mp4'));
  const b = await put(film(src, 'second.mp4'));
  for (const k of ['teams_on', 'knows_on']) ctx.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, '1');
  await files.attachments([a.id, b.id], 'https://app.test');
  assert.equal(svc.seen.length, 0);
  assert.equal(files.row(b.id).transcript, null);
  assert.equal(files.row(b.id).transcript_status, null);
});

test('switched on while its stills are being made, neither they nor its words go', async (t) => {
  const { ctx, files, put } = await rig(t);
  const f = await put(film(tmp('ttu-src-'), 'recording.mp4'));
  for (let i = 0; i < 400 && files.row(f.id).transcript_status !== 'done'; i++) await new Promise((r) => setTimeout(r, 25));
  const going = files.attachments([f.id], 'https://app.test');
  setTimeout(() => {
    for (const k of ['teams_on', 'knows_on']) ctx.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, '1');
  }, 20);
  const att = await going;
  assert.equal(att.images.length, 0);
  assert.doesNotMatch(att.text, /filters/);
});

test('a still opens only for somebody who may open the video', async (t) => {
  const { ctx, files, put } = await rig(t);
  const f = await put(film(tmp('ttu-src-'), 'recording.mp4'));
  await files.attachments([f.id], 'https://app.test');
  ctx.db.prepare('UPDATE files SET uploaded_by = 1 WHERE id = ?').run(f.id);
  let who = { id: 1, role: 'admin', email: 'a@x.test' };
  const auth = { middleware: (req, res, next) => { if (!who) return res.status(401).json({}); req.user = who; next(); }, session: () => null, hasOwner: () => true, sameOrigin: () => true };
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, files, auth, mcpToken: 'secret', log: quiet });
  const s = await new Promise((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
  t.after(() => { s.closeAllConnections(); s.close(); });
  const get = async (p) => (await fetch(`http://127.0.0.1:${s.address().port}${p}`)).status;
  assert.equal(await get(`/files/${f.id}/still/1`), 200);
  assert.match((await fetch(`http://127.0.0.1:${s.address().port}/files/${f.id}/still/1`)).headers.get('cache-control'), /no-cache/);
  assert.equal(await get(`/files/${f.id}/still/99`), 404);
  assert.equal(await get(`/files/${f.id}/still/x`), 404);
  who = { id: 7, role: 'member', email: 'b@x.test' };
  assert.equal(await get(`/files/${f.id}`), 404);
  assert.equal(await get(`/files/${f.id}/still/1`), 404);
  who = null;
  assert.equal(await get(`/files/${f.id}/still/1`), 401);
});
