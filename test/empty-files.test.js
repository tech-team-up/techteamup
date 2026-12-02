import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { createFiles, localFetcher } from '../src/files.js';
import { createApp } from '../src/server.js';
import { openDb } from '../src/db.js';
import { setup } from './helpers.js';
import { getTask as getTaskRow } from '../src/db.js';

// A zero-byte file named like a picture (a screen recorder's frame that was never
// written) must not be taken as a picture: the page would offer a thumbnail, every view would run
// the image library on nothing and log an app error each time.
const recorder = () => {
  const lines = { log: [], error: [] };
  return { lines, log: { log: (m) => lines.log.push(String(m)), error: (m) => lines.error.push(String(m)) } };
};

async function serve(t, ctx, files, log) {
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, files, mcpToken: 'secret', log });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test('an empty file on the agent host is not a picture: no thumbnail, no error, shown as words', async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const { lines, log } = recorder();
  const empty = '/srv/storage/qa/cast/c003837.jpg';
  const good = '/srv/storage/qa/cast/c003838.jpg';
  const real = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#07b2d0' } }).jpeg().toBuffer();
  // The host's file script answers `stat` for a zero-byte file with "0 inode/x-empty".
  const fetcher = {
    kind: 'ssh',
    stat: async (p) => (p === empty ? { size: 0, mime: 'inode/x-empty' } : { size: real.length, mime: 'image/jpeg' }),
    get: async (p, dest) => (fs.writeFileSync(dest, p === empty ? '' : real), true),
  };
  const files = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-empty-')), fetcher, log });
  const base = await serve(t, ctx, files, log);

  const { id } = files.forPath(empty);
  const checked = await files.check(files.row(id));
  assert.notEqual(checked.status, 'ok', 'a zero-byte file is not a usable file');
  assert.equal(checked.status, 'empty');

  const thumb = await fetch(`${base}/files/${id}/thumb`);
  assert.equal(thumb.status, 404);
  assert.equal((await fetch(`${base}/files/${id}/thumb`)).status, 404);
  assert.deepEqual((await (await fetch(`${base}/files/meta?ids=${id}`)).json())[id], { ok: false });
  assert.deepEqual(lines.error, [], 'nothing logged as an app error');

  // On the task page it stays as the words (like any file that can't be shown); the good one shows.
  await ctx.tasks.create({ brand: 'SC', project: 'Content', title: 'Screen recording', brief: 'b', start: false });
  ctx.adapter.messagesBySession[getTaskRow(ctx.db, 'SC-1').session_id] = [
    { role: 'user', content: 'Record it' },
    { role: 'assistant', content: `Frames: ${empty} and ${good}` },
  ];
  const goodId = files.forPath(good).id;
  await files.check(files.row(goodId));
  const html = await (await fetch(`${base}/t/SC-1`)).text();
  assert.doesNotMatch(html, new RegExp(`/files/${id}`), 'no chip or thumbnail for the empty file');
  assert.match(html, new RegExp(`/files/${goodId}/thumb`));
  assert.deepEqual(lines.error, []);
});

test('an empty local file is empty too', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-empty-l-'));
  const p = path.join(root, 'blank.png');
  fs.writeFileSync(p, '');
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const { lines, log } = recorder();
  const files = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-empty-c-')), fetcher: localFetcher({ roots: [root] }), log });
  const f = await files.check(files.forPath(p));
  assert.equal(f.status, 'empty');
  assert.equal(await files.thumb(f), null);
  assert.deepEqual(lines.error, []);
});

test('a file that is not a picture the app can read is tried once, not on every view, and is not an app error', async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const { lines, log } = recorder();
  let gets = 0;
  const fetcher = {
    kind: 'ssh',
    stat: async () => ({ size: 12, mime: 'image/jpeg' }),
    get: async (p, dest) => (gets++, fs.writeFileSync(dest, 'not a photo!'), true),
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-bad-'));
  const files = createFiles({ db: ctx.db, dir, fetcher, log });
  const { id } = files.forPath('/srv/storage/qa/broken.jpg');
  await files.check(files.row(id));
  for (let i = 0; i < 3; i++) assert.equal(await files.thumb(files.row(id)), null);
  assert.deepEqual(lines.error, [], 'an unreadable picture is not an app fault');
  assert.equal(lines.log.filter((l) => /thumbnail/.test(l)).length, 1, 'noted once, then remembered');
  // Remembered across a restart of the app too.
  const again = createFiles({ db: ctx.db, dir, fetcher, log });
  assert.equal(await again.thumb(again.row(id)), null);
  assert.equal(lines.log.filter((l) => /thumbnail/.test(l)).length, 1);
  assert.equal(gets, 1);
});

test('empty files already taken as pictures before the fix are put right when the app starts', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-empty-db-')), 'app.db');
  let db = openDb(file);
  db.prepare("INSERT INTO files (id, source, path, name, mime, kind, size, status, created_at) VALUES ('legacyempty1', 'remote', '/srv/a.jpg', 'a.jpg', 'inode/x-empty', 'image', 0, 'ok', 1)").run();
  db.prepare("INSERT INTO files (id, source, path, name, mime, kind, size, status, created_at) VALUES ('legacygood01', 'remote', '/srv/b.jpg', 'b.jpg', 'image/jpeg', 'image', 900, 'ok', 1)").run();
  db.close();
  db = openDb(file);
  assert.equal(db.prepare("SELECT status FROM files WHERE id = 'legacyempty1'").get().status, 'empty');
  assert.equal(db.prepare("SELECT status FROM files WHERE id = 'legacygood01'").get().status, 'ok');
  db.close();
});
