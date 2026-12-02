import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { createAsk } from '../src/ask.js';
import { createFiles } from '../src/files.js';
import { createApp } from '../src/server.js';
import { createTaskService } from '../src/tasks.js';
import { quiet, setup, until, settling } from './helpers.js';
import { getTask } from '../src/db.js';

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

test('Ask with files: the intake sees them, the task it files gets them and starts with them', async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const files = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-af-')), fetcher: null, log: quiet });
  const ask = createAsk({ db: ctx.db, adapter: ctx.adapter, baseUrl: 'https://app.test', tasks: ctx.tasks, attachments: (ids) => files.attachments(ids, 'https://app.test'), claim: files.claim, log: quiet, pollMs: 5 });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, ask, files, mcpToken: 'secret', log: quiet });
  const base = await listen(t, app);

  const photo = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#06748a' } }).png().toBuffer();
  const up = await (await fetch(`${base}/ask/upload?name=pasted-111200.png`, { method: 'PUT', headers: { 'Content-Type': 'image/png' }, body: photo })).json();
  assert.equal(up.kind, 'image');
  const pdf = await (await fetch(`${base}/ask/upload?name=brief.pdf`, { method: 'PUT', headers: { 'Content-Type': 'application/pdf' }, body: '%PDF-1.4 test' })).json();
  assert.equal(pdf.kind, 'pdf');
  assert.equal(files.row(up.id).task_id, null);

  // Files with no words are a valid ask.
  const r = await fetch(`${base}/ask`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: '', files: [up.id, pdf.id] }) });
  assert.equal(r.status, 200);
  const { id } = await r.json();
  await until(() => ctx.adapter.runs.length === 1);
  const intake = ctx.adapter.runs[0];
  assert.match(intake.instructions, /start=false/);
  assert.match(intake.input[0].content[0].text, /\[Attached files\]\n- pasted-111200\.png .*\n- brief\.pdf/);
  assert.match(intake.input[0].content[1].image_url.url, /^data:image\/jpeg;base64,/);

  // The intake files the task without starting it; the app starts it with the files.
  await ctx.tasks.create({ brand: 'SC', project: 'Content', title: 'Fix the banner', brief: 'Fix the banner shown in the screenshot.', start: false });
  ctx.adapter.status[intake.id] = { status: 'completed', output: 'SC-1' };
  await until(() => ask.get(id).status === 'done');
  assert.equal(ask.get(id).ref, 'SC-1');
  const task = getTask(ctx.db, 'SC-1');
  assert.equal(files.row(up.id).task_id, task.id);
  assert.equal(files.row(pdf.id).task_id, task.id);
  const first = ctx.adapter.runs[1];
  assert.equal(first.sessionId, task.session_id);
  assert.match(first.input[0].content[0].text, /^Fix the banner shown in the screenshot\.\n\n\[Attached files\]/);
  assert.equal(first.input[0].content.filter((c) => c.type === 'image_url').length, 1);

  // The thread shows the files with the request.
  ctx.adapter.messagesBySession[task.session_id] = [{ role: 'user', content: first.input[0].content[0].text }];
  const html = await (await fetch(`${base}/t/SC-1`)).text();
  const req = html.slice(html.indexOf('Your request'));
  assert.match(req.slice(0, req.indexOf('</li>')), new RegExp(`/files/${up.id}/thumb`));
  assert.match(html, /data-upload="\/t\/SC-1\/upload"/);
});

test('Ask with files: if the intake started the task anyway, the files follow as a message', async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const files = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-ag-')), fetcher: null, log: quiet });
  const f = await files.saveUpload({ name: 'clip.mp4', mime: 'video/mp4', stream: fs.createReadStream(new URL(import.meta.url)), taskId: null });
  const ask = createAsk({ db: ctx.db, adapter: ctx.adapter, baseUrl: 'https://app.test', tasks: ctx.tasks, attachments: (ids) => files.attachments(ids, 'https://app.test'), claim: files.claim, log: quiet, pollMs: 5 });
  const id = ask.start('Edit this video', { files: [f.id] });
  await until(() => ctx.adapter.runs.length === 1);
  await ctx.tasks.create({ brand: 'SC', project: 'Content', title: 'Edit video', brief: 'Edit it', start: true });
  ctx.adapter.status[ctx.adapter.runs[0].id] = { status: 'completed', output: 'SC-1' };
  await until(() => ask.get(id).status === 'done');
  const q = ctx.db.prepare('SELECT text FROM queued').all();
  assert.equal(q.length, 1);
  assert.match(q[0].text, /clip\.mp4 \(video\/mp4/);
  assert.equal(getTask(ctx.db, 'SC-1').request, 'Edit this video');
});

test('a composer upload joins its task when sent; one removed before sending is deleted', async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const files = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-ac-')), fetcher: null, log: quiet });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, files, mcpToken: 'secret', log: quiet });
  const base = await listen(t, app);
  await ctx.tasks.create({ brand: 'SC', project: 'Content', title: 'T', brief: 'b', start: false });
  const put = async (name) => (await fetch(`${base}/t/SC-1/upload?name=${name}`, { method: 'PUT', headers: { 'Content-Type': 'application/pdf' }, body: '%PDF-1.4' })).json();
  const keep = await put('keep.pdf');
  const drop = await put('drop.pdf');
  assert.equal(files.row(keep.id).task_id, null);
  assert.deepEqual(await (await fetch(`${base}/uploads/${drop.id}`, { method: 'DELETE' })).json(), { ok: true });
  assert.equal(files.row(drop.id), null);
  await fetch(`${base}/t/SC-1/message`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ text: 'Here', files: [keep.id] }) });
  assert.equal(files.row(keep.id).task_id, getTask(ctx.db, 'SC-1').id);
  // A sent file can't be deleted this way.
  assert.deepEqual(await (await fetch(`${base}/uploads/${keep.id}`, { method: 'DELETE' })).json(), { ok: false });
});

test("a message with files and the assistant's recalled memory shows only the owner's words", async () => {
  const { stripAttachmentLines } = await import('../src/files.js');
  const stored = 'What colour is it?\n\n[Attached files]\n- a.png (image/png, 2 KB): https://app.test/files/abcdefghijkl (GET with your TechTeamUp MCP Bearer token)\n[screenshot]\n<memory-context>\n[System note: recalled]\n\n## User Representation\nfacts\n</memory-context>';
  assert.equal(stripAttachmentLines(stored), 'What colour is it?');
});

test('the same question asked twice gets its own session (titles must be unique)', async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const titles = [];
  const create = ctx.adapter.createSession;
  ctx.adapter.createSession = async (title) => {
    if (titles.includes(title)) throw new Error(`Hermes POST /api/sessions -> 400: Title '${title}' is already in use by session x`);
    titles.push(title);
    return create(title);
  };
  const ask = createAsk({ db: ctx.db, adapter: ctx.adapter, baseUrl: 'https://app.test', log: quiet, pollMs: 5 });
  ask.start('What day is it?');
  ask.start('What day is it?');
  await until(() => ctx.adapter.runs.length === 2);
  assert.deepEqual(titles, ['Ask: What day is it?', 'Ask: What day is it? (2)']);
  for (const r of ctx.adapter.runs) ctx.adapter.status[r.id] = { status: 'completed', output: 'Tuesday' }; // let both asks end
});

test('a picture sent while the assistant is busy still reaches it inline when the queue runs', async (t) => {
  const ctx = setup();
  const seen = [];
  const tasks = createTaskService({ db: ctx.db, adapter: ctx.adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10, images: async (ids) => (seen.push(...ids), ['data:image/jpeg;base64,AAAA']) });
  settling(tasks);
  t.after(() => {
    tasks.stop();
    ctx.tasks.stop();
  });
  await tasks.create({ brand: 'SC', project: 'Content', title: 'Busy', brief: 'b', start: true });
  const r = await tasks.message('SC-1', 'Also this', { files: { text: '[Attached files]\n- a.png (image/png, 1 KB): https://app.test/files/abcdefghijkl (GET with your TechTeamUp MCP Bearer token)', images: ['x'] } });
  assert.equal(r.queued, true);
  ctx.adapter.status[ctx.adapter.runs[0].id] = { status: 'completed' };
  await until(() => ctx.adapter.runs.length === 2, 2000);
  assert.deepEqual(seen, ['abcdefghijkl']);
  const input = ctx.adapter.runs[1].input;
  assert.match(input[0].content[0].text, /Also this/);
  assert.equal(input[0].content[1].image_url.url, 'data:image/jpeg;base64,AAAA');
});
