import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setOwner } from '../src/auth.js';
import { createApp } from '../src/server.js';
import { createAppFeedback, decodeImage } from '../src/appfeedback.js';
import { createFiles } from '../src/files.js';
import { findBrand, getTask } from '../src/db.js';
import { saveWorkspaceRule } from '../src/people.js';
import { quiet, setup, until } from './helpers.js';

import sharp from 'sharp';

// A real small JPEG, as the tab sends it.
const JPEG = `data:image/jpeg;base64,${(await sharp({ create: { width: 8, height: 6, channels: 3, background: '#c00' } }).jpeg().toBuffer()).toString('base64')}`;
const CID = '6f1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

const rigs = [];
after(() => rigs.forEach((s) => s.tasks.stop()));

function rig({ brand = 'Systems' } = {}) {
  const s = setup();
  rigs.push(s);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-fb-'));
  fs.mkdirSync(path.join(dir, 'uploads'));
  const files = createFiles({ db: s.db, dir, log: quiet });
  const feedback = createAppFeedback({ db: s.db, tasks: s.tasks, files, baseUrl: 'https://app.test', brand, project: 'TechTeamUp', log: quiet });
  return { ...s, files, feedback };
}

test('feedback from the tab files a task about the app, in its project, and starts it', async () => {
  const { db, adapter, feedback } = rig();
  const r = await feedback.submit({ kind: 'idea', message: 'The inbox could show\nmore lines', page: 'https://app.test/', viewport: '390x844', client_id: CID }, { userAgent: 'TestBrowser/1' });
  assert.match(r.ref, /^SYS-\d+$/);
  const t = getTask(db, r.ref);
  assert.equal(t.title, 'TechTeamUp feedback: The inbox could show');
  assert.equal(t.project?.name, 'TechTeamUp');
  assert.equal(t.request, 'The inbox could show\nmore lines');
  assert.match(t.brief, /Idea/);
  assert.match(t.brief, /Page: https:\/\/app\.test\/\. Screen: 390x844\. Browser: TestBrowser\/1/);
  assert.match(t.brief, /Screenshot: none sent/);
  await until(() => adapter.runs.length === 1);
});

test('a retried send (same device id) never files a second task', async () => {
  const { db, feedback } = rig();
  const a = await feedback.submit({ message: 'Button does nothing', client_id: CID });
  const before = db.prepare('SELECT count(*) n FROM tasks').get().n;
  const b = await feedback.submit({ message: 'Button does nothing', client_id: CID });
  assert.equal(a.ref, b.ref);
  assert.equal(db.prepare('SELECT count(*) n FROM tasks').get().n, before);
  assert.equal(db.prepare('SELECT count(*) n FROM app_feedback').get().n, 1);
});

test('the screenshot is attached to the task and its first run sees it', async () => {
  const { db, adapter, feedback } = rig();
  const r = await feedback.submit({ message: 'Wrong count on the card', image: JPEG, auto_screenshot: true, client_id: CID });
  const t = getTask(db, r.ref);
  const f = db.prepare("SELECT * FROM files WHERE task_id = ? AND source = 'upload'").get(t.id);
  assert.ok(f, 'file joined the task');
  assert.match(f.name, /^feedback-screenshot-.*\.jpg$/);
  assert.match(t.brief, /Screenshot: attached \(the page as they saw it/);
  await until(() => adapter.runs.length === 1);
  const input = adapter.runs[0].input;
  assert.ok(Array.isArray(input), 'run input carries the image');
  assert.ok(input[0].content.some((c) => c.type === 'image_url'));
});

test('where new tasks go to a person, feedback waits for them, with or without a picture', async () => {
  const { db, adapter, feedback } = rig();
  await setOwner(db, 'owner@example.test', 'correct horse battery staple');
  saveWorkspaceRule(db, findBrand(db, 'Systems').id, { assign_to: 'person' });
  for (const image of [null, JPEG]) {
    const r = await feedback.submit({ message: 'Wrong count on the card', image });
    const t = getTask(db, r.ref);
    assert.match(t.worker, /^user:/);
    assert.equal(t.start_pending, 0, image ? 'with a picture' : 'without one');
    if (image) assert.ok(db.prepare("SELECT 1 FROM files WHERE task_id = ? AND source = 'upload'").get(t.id), 'the picture is on the task');
  }
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(adapter.runs.length, 0);
});

test('refuses empty, over-long and non-image sends; caps at 20 an hour', async () => {
  const { feedback } = rig();
  await assert.rejects(feedback.submit({ message: 'x' }), { status: 422 });
  await assert.rejects(feedback.submit({ message: 'x'.repeat(5001) }), { status: 422 });
  await assert.rejects(feedback.submit({ message: 'hello there', image: 'data:image/png;base64,aGVsbG8=' }), /isn't an image/);
  assert.throws(() => decodeImage('data:text/html;base64,PGI+'), /PNG, JPG or WebP/);
  for (let i = 0; i < 20; i++) await feedback.submit({ message: `item ${i} please` });
  await assert.rejects(feedback.submit({ message: 'one more please' }), { status: 429 });
});

test('pages carry the Feedback tab only when it is set up; POST /api/feedback answers', async () => {
  const { db, tasks, adapter, feedback } = rig();
  const app = createApp({ db, tasks, adapter, labeller: null, ask: null, feedback, mcpToken: 'x', log: quiet });
  const srv = app.listen(0);
  try {
    const base = `http://127.0.0.1:${srv.address().port}`;
    const html = await (await fetch(`${base}/`)).text();
    assert.match(html, /<script type="module" src="\/static\/v\/dev\/feedback\/feedback-tab\.js" data-endpoint="\/api\/feedback" data-app="TechTeamUp"/);
    const r = await fetch(`${base}/api/feedback`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'Hello from the tab', client_id: CID }) });
    assert.equal(r.status, 201);
    assert.match((await r.json()).message, /Thanks, sent/);
    const bad = await fetch(`${base}/api/feedback`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: '' }) });
    assert.equal(bad.status, 422);
  } finally {
    srv.close();
  }
  const off = rig({ brand: '' });
  const app2 = createApp({ db: off.db, tasks: off.tasks, adapter: off.adapter, labeller: null, ask: null, feedback: off.feedback, mcpToken: 'x', log: quiet });
  const srv2 = app2.listen(0);
  try {
    const html = await (await fetch(`http://127.0.0.1:${srv2.address().port}/`)).text();
    assert.doesNotMatch(html, /feedback-tab/);
  } finally {
    srv2.close();
  }
});

test('feedback from before senders were kept is the one person\'s only where nobody else was ever added', () => {
  for (const [added, n] of [[false, 1], [true, 0]]) {
    const { db } = setup();
    db.exec("CREATE TABLE app_feedback (client_id TEXT PRIMARY KEY, task_ref TEXT NOT NULL, created_at INTEGER NOT NULL)");
    db.prepare("DELETE FROM users").run();
    db.prepare("INSERT INTO users (id, email, pass_hash, created_at, name, role) VALUES (1, 'o@example.test', 'x', 1, 'O', 'admin')").run();
    if (added) db.prepare("INSERT INTO meta (key, value) VALUES ('last_person_id', '2')").run();
    db.prepare("INSERT INTO app_feedback VALUES ('a', 'X-1', 1)").run();
    createAppFeedback({ db, tasks: null, baseUrl: '', brand: '', log: quiet });
    assert.equal(db.prepare('SELECT count(*) n FROM app_feedback WHERE user_id = 1').get().n, n);
  }
});
