/* global document */
// Files the owner sends show in the chat where they were sent, as previews (an image is a
// thumbnail that opens full size), at every stage: while the run they started is going, while a
// message waits in the queue, and once the run has ended. A request's screenshot once showed on the Files
// page only: the request's files were read from the opening message in the transcript, and that
// message is left out of the thread while the run it started is going.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import Database from 'better-sqlite3';
import { chromium } from 'playwright-core';
import { ownerBody } from '../src/views.js';
import { createAsk } from '../src/ask.js';
import { createFiles } from '../src/files.js';
import { createApp } from '../src/server.js';
import { openDb, getTask } from '../src/db.js';
import { pageReady, quiet, setup, until } from './helpers.js';

async function listen(t, app) {
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

const png = () => sharp({ create: { width: 40, height: 40, channels: 3, background: '#06748a' } }).png().toBuffer();
const upload = async (base, where, name, type, body) => (await fetch(`${base}${where}?name=${name}`, { method: 'PUT', headers: { 'Content-Type': type }, body })).json();
const bubble = (html, marker) => {
  const at = html.indexOf(marker);
  assert.ok(at >= 0, `no "${marker}" in the thread`);
  const start = html.lastIndexOf('<li', at);
  return html.slice(start, html.indexOf('</li>', at));
};
// The first event the live stream sends (its replay of the going run).
async function firstLive(base, ref) {
  const ac = new AbortController();
  const res = await fetch(`${base}/t/${ref}/live`, { signal: ac.signal });
  const reader = res.body.getReader();
  let buf = '';
  while (!buf.includes('\n\n')) buf += new TextDecoder().decode((await reader.read()).value);
  ac.abort();
  return JSON.parse(buf.slice(buf.indexOf('data: ') + 6, buf.indexOf('\n\n')));
}

function world(t) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const files = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-im-')), fetcher: null, log: quiet });
  const ask = createAsk({ db: ctx.db, adapter: ctx.adapter, baseUrl: 'https://app.test', tasks: ctx.tasks, attachments: (ids) => files.attachments(ids, 'https://app.test'), claim: files.claim, log: quiet, pollMs: 5 });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, ask, files, mcpToken: 'secret', log: quiet });
  return { ...ctx, files, ask, app };
}

test('a picture sent with the request shows in Your request while the run it started is going', async (t) => {
  const w = world(t);
  const base = await listen(t, w.app);
  const up = await upload(base, '/ask/upload', 'pasted-151714.png', 'image/png', await png());
  const { id } = await (await fetch(`${base}/ask`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Are we improving the review loops?', files: [up.id] }) })).json();
  await until(() => w.adapter.runs.length === 1);
  await w.tasks.create({ brand: 'SC', project: 'Content', title: 'Review loops', brief: 'Look at the run in the screenshot.', request: 'Are we improving the review loops?', start: false });
  w.adapter.status[w.adapter.runs[0].id] = { status: 'completed', output: 'SC-1' };
  await until(() => w.ask.get(id).status === 'done');
  await until(() => w.adapter.runs.length === 2);
  const task = getTask(w.db, 'SC-1');
  assert.equal(w.files.row(up.id).task_id, task.id);
  assert.equal(w.files.row(up.id).sent_with, 'request');

  // The run is still going, and Hermes has stored its opening message (with the file list) at
  // the time the run began: the page leaves that message out while the run goes.
  const first = w.adapter.runs[1];
  w.adapter.messagesBySession[task.session_id] = [{ role: 'user', content: first.input[0].content[0].text, timestamp: Date.now() / 1000 }];
  const page = await (await fetch(`${base}/t/SC-1`)).text();
  const req = bubble(page, 'Your request');
  assert.match(req, new RegExp(`<a class="ftile" href="/files/${up.id}" data-viewer[^>]*><img src="/files/${up.id}/thumb"`), 'a thumbnail that opens the picture full size');
  const partial = await (await fetch(`${base}/t/SC-1/partial`)).json();
  assert.match(bubble(partial.thread, 'Your request'), new RegExp(`/files/${up.id}/thumb`));
  // Shown once: not again further down when the run ends and the brief is in the thread.
  w.db.prepare("UPDATE tasks SET status = 'review' WHERE id = ?").run(task.id);
  w.adapter.status[first.id] = { status: 'completed' };
  await until(() => !w.tasks.activeRun(task.id));
  const after = (await (await fetch(`${base}/t/SC-1/partial`)).json()).thread;
  assert.equal(after.split(`/files/${up.id}/thumb`).length - 1, 1);
  assert.match(bubble(after, 'Your request'), new RegExp(`/files/${up.id}/thumb`));
});

test('files sent with a later message show as previews while queued, while its run goes, and after', async (t) => {
  const w = world(t);
  const base = await listen(t, w.app);
  await w.tasks.create({ brand: 'SC', project: 'Content', title: 'Fix the banner', brief: 'Fix the banner.', start: true });
  const task = getTask(w.db, 'SC-1');
  const opening = w.adapter.runs[0];

  // Sent while the first run is going: it waits in the queue, shown with its picture and PDF.
  const pic = await upload(base, '/t/SC-1/upload', 'banner.png', 'image/png', await png());
  const pdf = await upload(base, '/t/SC-1/upload', 'spec.pdf', 'application/pdf', '%PDF-1.4 test');
  const sent = await (await fetch(`${base}/t/SC-1/message`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ text: 'Like this one', files: [pic.id, pdf.id] }) })).json();
  assert.equal(sent.queued, true);
  assert.equal(w.files.row(pic.id).sent_with, 'message');
  for (const q of [sent.queue, (await (await fetch(`${base}/t/SC-1/partial`)).json()).queue]) {
    const b = bubble(q, 'Like this one');
    assert.match(b, new RegExp(`data-viewer data-fid="${pic.id}"[^>]*><img src="/files/${pic.id}/thumb"`));
    assert.match(b, new RegExp(`href="/files/${pdf.id}"[^>]*>.*spec\\.pdf`));
    assert.doesNotMatch(b, /Attached files|Bearer token/);
  }

  // The first run ends; the message starts the next run. The live stream's opening shows it with previews.
  w.adapter.status[opening.id] = { status: 'completed' };
  await until(() => w.adapter.runs.length === 2);
  const live = await firstLive(base, 'SC-1');
  assert.equal(live.kind, 'message');
  assert.match(live.input, /\[Attached files\]/, 'the raw input still goes, so the page can match its Sent bubble');
  assert.match(live.html, new RegExp(`/files/${pic.id}/thumb`));
  assert.match(live.html, /spec\.pdf/);
  assert.doesNotMatch(live.html, /Attached files|Bearer token/);

  // Once that run ends, the thread shows the message from the transcript with the same previews.
  const msg = w.adapter.runs[1];
  const text = typeof msg.input === 'string' ? msg.input : msg.input[0].content[0].text;
  w.adapter.messagesBySession[task.session_id] = [
    { role: 'user', content: `Task "Fix the banner": Fix the banner.`, timestamp: Date.now() / 1000 - 60 },
    { role: 'assistant', content: 'On it.', timestamp: Date.now() / 1000 - 50 },
    { role: 'user', content: text, timestamp: Date.now() / 1000 - 10 },
  ];
  w.db.prepare("UPDATE tasks SET status = 'review' WHERE id = ?").run(task.id);
  w.adapter.status[msg.id] = { status: 'completed' };
  await until(() => !w.tasks.activeRun(task.id));
  const thread = (await (await fetch(`${base}/t/SC-1/partial`)).json()).thread;
  const b = bubble(thread, 'Like this one');
  assert.match(b, new RegExp(`/files/${pic.id}/thumb`));
  assert.match(b, /spec\.pdf/);
  assert.doesNotMatch(b, /Attached files|Bearer token/);
  assert.doesNotMatch(thread.slice(0, thread.indexOf('Like this one')), new RegExp(pic.id), 'a message file is not shown with the request');
});

test('existing uploads learn which message they came with when the column is added', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-mig-')), 'old.db');
  openDb(file).close();
  // An app from before previews in the chat: no sent_with column yet.
  const raw = new Database(file);
  raw.exec('ALTER TABLE files DROP COLUMN sent_with');
  const ins = raw.prepare("INSERT INTO files (id, source, path, name, mime, kind, size, status, task_id, created_at) VALUES (?, 'upload', ?, ?, 'image/png', 'image', 1, 'ok', ?, 1)");
  ins.run('askfile00001', '/x/a.png', 'pasted-1.png', 7);
  ins.run('feedback0001', '/x/b.png', 'feedback-screenshot-2026-10-28-15-00-00.png', 8);
  ins.run('msgfile00001', '/x/c.png', 'later.png', 7);
  ins.run('unsent000001', '/x/d.png', 'chip.png', null);
  raw.prepare("INSERT INTO asks (id, text, files, started, status, ref) VALUES ('a1', 'x', ?, 1, 'done', 'SYS-1')").run(JSON.stringify(['askfile00001']));
  raw.close();
  const db = openDb(file);
  const got = Object.fromEntries(db.prepare('SELECT id, sent_with FROM files').all().map((r) => [r.id, r.sent_with]));
  assert.deepEqual(got, { askfile00001: 'request', feedback0001: 'request', msgfile00001: 'message', unsent000001: null });
  db.close();
});

// Until the picture on the page (whichever element matches now) has loaded and has real pixels.
// (Awaiting img.decode() once failed at random under load with "The source image cannot be decoded":
// it rejects when the image's request is replaced while decoding, as a live update of the thread can.)
const shown = (page, sel) => page.waitForFunction((q) => {
  const img = document.querySelector(q);
  return !!img && img.complete && img.naturalWidth > 0;
}, sel, { timeout: 30_000 });

for (const [label, viewport] of [['desktop', { width: 1440, height: 900 }], ['phone', { width: 390, height: 844 }]]) {
  test(`attachment previews through the real page (${label})`, { timeout: 60000 }, async (t) => {
    const w = world(t);
    const base = await listen(t, w.app);
    const picture = await png();
    const up = await upload(base, '/ask/upload', 'request.png', 'image/png', picture);
    await w.tasks.create({ brand: 'SC', title: 'Preview browser check', brief: 'Check this image', request: 'Check this image', start: false });
    const task = getTask(w.db, 'SC-1');
    w.files.claim([up.id], task.id, 'request');
    await w.tasks.startRun(task, 'start', 'Check this image');
    const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport, ...(label === 'phone' ? { isMobile: true, hasTouch: true } : {}) });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${base}/t/SC-1`);
    await pageReady(page); // the viewer opens on a click only once the page's script has run
    const preview = page.locator(`[data-part="thread"] [data-viewer][data-fid="${up.id}"]`);
    await preview.waitFor({ state: 'visible' });
    await shown(page, `[data-part="thread"] [data-viewer][data-fid="${up.id}"] img`);
    await preview.click();
    await page.waitForFunction((id) => [...document.querySelectorAll('img')].some((i) => i.getAttribute('src') === `/files/${id}` && i.complete && i.naturalWidth > 0), up.id);
    await page.keyboard.press('Escape');

    // Use the actual composer to upload another image and send it while a run is going.
    await page.locator('form.composer input[type="file"]').setInputFiles({ name: 'later.png', mimeType: 'image/png', buffer: picture });
    await page.locator('form.composer .chip-file:not(.busy)').waitFor({ state: 'visible' });
    await page.fill('form.composer textarea', 'Later picture');
    await page.click('form.composer .send');
    const queuedPic = page.locator('[data-part="queue"] [data-viewer] img');
    await queuedPic.waitFor({ state: 'visible' });
    const src = await queuedPic.getAttribute('src');
    assert.ok(src.endsWith('/thumb'));
    const nextId = src.split('/')[2];
    assert.doesNotMatch(await page.locator('[data-part="queue"]').innerText(), /Attached files|Bearer token/);
    w.adapter.status[w.adapter.runs[0].id] = { status: 'completed' };
    await until(() => w.adapter.runs.length === 2);
    const livePic = page.locator(`[data-part="live"] [data-viewer][data-fid="${nextId}"] img`);
    await livePic.waitFor({ state: 'visible' });
    await shown(page, `[data-part="live"] [data-viewer][data-fid="${nextId}"] img`);
    await livePic.click();
    await page.waitForFunction((id) => [...document.querySelectorAll('img')].some((i) => i.getAttribute('src') === `/files/${id}` && i.complete && i.naturalWidth > 0), nextId);
    await page.keyboard.press('Escape');
    assert.deepEqual(errors, []);
  });
}

test('video and audio get playable controls; documents retain download links', () => {
  const items = {
    video0000001: { id: 'video0000001', kind: 'video', name: 'clip.mp4' },
    audio0000001: { id: 'audio0000001', kind: 'audio', name: 'note.mp3' },
    document0001: { id: 'document0001', kind: 'doc', name: 'notes.docx' },
  };
  const html = ownerBody('[Attached files]\n' + Object.keys(items).map((id) => `- /files/${id}`).join('\n'), (f) => items[f.id]);
  assert.match(html, /data-video="\/files\/video0000001"/);
  assert.match(html, /<audio controls preload="none" src="\/files\/audio0000001"/);
  assert.match(html, /href="\/files\/document0001\?download=1"/);
  assert.doesNotMatch(html, /Attached files/);
});
