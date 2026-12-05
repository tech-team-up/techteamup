import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { createFiles } from '../src/files.js';
import { createHelp } from '../src/help.js';
import { quiet, setup, tick } from './helpers.js';

// Security pass 5 Dec 2026: Help & feedback takes a voice note by its upload id. The note must be the
// sender's own unsent upload: another person's recording is never typed up into a public post, and is
// never deleted by someone else's report.

const PW = 'correct horse battery staple';

test('a help report takes only the sender\'s own voice note, never another person\'s', async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const { db } = ctx;
  await setOwner(db, 'owner@example.test', PW);
  await addPerson(db, { email: 'priya@example.test', name: 'Priya', role: 'member', password: PW });
  const kate = await addPerson(db, { email: 'kate@example.test', name: 'Kate', role: 'member', password: PW });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-pt1205h-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = createFiles({ db, dir, fetcher: null, log: quiet });
  const note = await files.saveUpload({ name: 'note.webm', mime: 'audio/webm', stream: Readable.from([Buffer.from('not really audio')]), taskId: null, by: kate });
  db.prepare("UPDATE files SET transcript_status = 'done', transcript = ? WHERE id = ?").run('Kate private words about the payroll', note.id);
  const posted = [];
  const help = createHelp({ db, files, relayUrl: 'https://relay.test', fetchImpl: async (u, o) => (posted.push(JSON.parse(o.body)), new Response(JSON.stringify({ url: 'https://github.com/x/y/issues/1', number: 1 }), { status: 201 })), log: quiet, pollMs: 5, retryMs: 10 });
  const auth = createAuth({ db, log: quiet, delayMs: 1 });
  const a = createApp({ db, tasks: ctx.tasks, adapter: ctx.adapter, auth, files, help, mcpToken: 'k', log: quiet });
  const server = await new Promise((r) => {
    const s = a.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: new URLSearchParams({ email: 'priya@example.test', password: PW, next: '/' }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const res = await fetch(`${base}/api/help`, { method: 'POST', headers: { cookie, Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'problem', voice: note.id }) });
  await tick(200);
  assert.ok(res.status >= 400, `another person's voice note was taken (${res.status})`);
  assert.equal(posted.length, 0, 'nothing was posted');
  assert.ok(files.row(note.id), 'Kate\'s recording is still there');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM help_reports').get().n, 0);
});
