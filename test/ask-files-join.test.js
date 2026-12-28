// Words sent from the Ask box with a file (a voice note, a screenshot, a PDF) about a task that is
// already there go into that task with the file, whatever state it is in, exactly as words without one
// do: its card stays as it was, no second task is made, and its brief is never run again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import sharp from 'sharp';
import { createAsk, intakeInstructions } from '../src/ask.js';
import { createFiles } from '../src/files.js';
import { createApp } from '../src/server.js';
import { chatInstructions, processChatInstructions, routineChatInstructions, workspaceChatInstructions } from '../src/tasks.js';
import { getTask } from '../src/db.js';
import { quiet, setup, until } from './helpers.js';

const SPOKEN = 'It still is not right. A child has to understand the ending.';

async function serve(t) {
  const ctx = setup();
  const files = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-aj-')), fetcher: null, log: quiet });
  const make = () => createAsk({ db: ctx.db, adapter: ctx.adapter, baseUrl: 'https://app.test', tasks: ctx.tasks, attachments: (ids) => files.attachments(ids, 'https://app.test'), claim: files.claim, log: quiet, pollMs: 5 });
  const ask = make();
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, ask, files, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ask.stop();
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const send = async (args) => {
    const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer secret' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'task_message', arguments: args } }) });
    const body = await res.text();
    const msg = JSON.parse(body.startsWith('{') ? body : body.split('\n').find((l) => l.startsWith('data:')).slice(5));
    return { isError: !!msg.result.isError, data: msg.result.content[0].text };
  };
  const upload = (name, mime, bytes) => files.saveUpload({ name, mime, stream: Readable.from([bytes]), taskId: null });
  const voice = async () => {
    const f = await upload('voice-note.webm', 'audio/webm', Buffer.from('sound'));
    ctx.db.prepare("UPDATE files SET kind = 'audio', transcript = ?, transcript_status = 'done' WHERE id = ?").run(SPOKEN, f.id);
    return f;
  };
  const photo = async () => upload('page.png', 'image/png', await sharp({ create: { width: 20, height: 20, channels: 3, background: '#06748a' } }).png().toBuffer());
  const pdf = () => upload('notes.pdf', 'application/pdf', Buffer.from('%PDF-1.4 test'));
  const task = async (title) => (await ctx.tasks.create({ brand: 'SC', title, brief: 'The whole first brief', start: false })).ref;
  return { ...ctx, ask, make, files, base, send, voice, photo, pdf, task };
}
const words = (input) => (typeof input === 'string' ? input : input[0].content.filter((c) => c.type === 'text').map((c) => c.text).join('\n'));
const card = (db, ref) => (({ status, needs, options, context, action, result, purpose }) => ({ status, needs, options, context, action, result, purpose }))(getTask(db, ref));
const count = (db, sql) => db.prepare(sql).get().n;

// One ask with files, whose intake posts the words into `ref`. Returns the run the task got.
async function join(c, ref, { text = '', files, posted = text }) {
  const n = c.adapter.runs.length;
  const id = c.ask.start(text, { files: files.map((f) => f.id) });
  await until(() => c.adapter.runs.length === n + 1);
  const intake = c.adapter.runs[n];
  const r = await c.send({ ref, text: posted, via: 'Ask box', ask: id });
  assert.equal(r.isError, false, r.data);
  await until(() => c.adapter.runs.length === n + 2);
  c.adapter.status[intake.id] = { status: 'completed', output: ref };
  await until(() => c.ask.get(id).status === 'done');
  return { id, intake, run: c.adapter.runs[n + 1] };
}

const STATES = {
  'needs you, with questions open': (c, ref) => c.tasks.update(ref, { status: 'needs_you', needs: '2 decisions', questions: [{ question: 'Which ending?', options: ['A', 'B'] }, { question: 'Print it?', options: ['Yes', 'No'] }] }),
  'needs you, with an approval': (c, ref) => c.tasks.update(ref, { status: 'needs_you', needs: 'Send the book?', context: 'To: a printer', action: 'Send the book' }),
  'ready for review': (c, ref) => c.tasks.update(ref, { status: 'review', summary: 'Made', next_step: 'nothing', result: 'The new version', purpose: 'A book' }),
};

for (const [state, put] of Object.entries(STATES)) {
  test(`a voice note about a task that is ${state} reaches it with its words, and the card stays as it was`, async (t) => {
    const c = await serve(t);
    const ref = await c.task('Make the book');
    put(c, ref);
    const before = card(c.db, ref);
    const note = await c.voice();
    // The intake may pass the typed-up words on as well: they are not said twice.
    const { id, run } = await join(c, ref, { files: [note], posted: SPOKEN });
    assert.match(words(run.input), /^\[Relayed from Ask box \(the card stays open\)\]\s+\[Attached files\]\n- voice-note\.webm /);
    assert.equal(words(run.input).split(SPOKEN).length, 2, 'the words once');
    assert.deepEqual(card(c.db, ref), before);
    assert.equal(count(c.db, 'SELECT COUNT(*) n FROM questions WHERE answer IS NOT NULL'), 0);
    assert.equal(count(c.db, 'SELECT COUNT(*) n FROM decisions WHERE answered_at IS NOT NULL'), 0);
    assert.equal(count(c.db, 'SELECT COUNT(*) n FROM tasks'), 1, 'no second task');
    assert.equal(c.ask.get(id).ref, ref);
    assert.equal(c.ask.get(id).joined, true);
    assert.equal(c.adapter.runs.length, 2, 'one turn, never the brief again');
  });
}

test('a picture and a PDF with typed words carry a Done task on, shown with that message and not its request', async (t) => {
  const c = await serve(t);
  const ref = await c.task('Make the book');
  c.db.prepare("UPDATE tasks SET status = 'done' WHERE ref = ?").run(ref);
  const [img, pdf] = [await c.photo(), await c.pdf()];
  const { intake, run } = await join(c, ref, { text: 'Page 4 of the book is wrong', files: [img, pdf] });
  assert.match(words(intake.input), /page\.png/);
  assert.match(words(run.input), /^\[Relayed from Ask box\] Page 4 of the book is wrong\n\n\[Attached files\]\n- page\.png .*\n- notes\.pdf /);
  assert.equal(run.input[0].content.filter((x) => x.type === 'image_url').length, 1, 'the picture is inline');
  const task = getTask(c.db, ref);
  assert.equal(task.status, 'working');
  for (const f of [img, pdf]) assert.equal(c.files.row(f.id).task_id, task.id);
  assert.deepEqual(c.files.requestFiles(task.id), []);
  assert.equal(task.request, '', 'a later message is never the request the task was made from');
  assert.equal(count(c.db, 'SELECT COUNT(*) n FROM tasks'), 1);
  // The task's page shows the words and both files.
  c.adapter.messagesBySession[task.session_id] = [{ role: 'user', content: words(run.input) }];
  const html = await (await fetch(`${c.base}/t/${ref}`)).text();
  assert.match(html, /Page 4 of the book is wrong/);
  assert.match(html, new RegExp(`/files/${img.id}`));
  assert.match(html, new RegExp(`/files/${pdf.id}`));
});

test('files sent while the task has a turn going wait with their words, and none are lost', async (t) => {
  const c = await serve(t);
  const ref = await c.task('Make the book');
  await c.tasks.message(ref, 'Start');
  await until(() => c.adapter.runs.length === 1);
  const id = c.ask.start('', { files: [(await c.voice()).id] });
  await until(() => c.adapter.runs.length === 2);
  assert.equal((await c.send({ ref, text: '', via: 'Ask box', ask: id })).isError, false);
  c.adapter.status[c.adapter.runs[1].id] = { status: 'completed', output: ref };
  await until(() => c.ask.get(id).status === 'done');
  assert.match(c.db.prepare('SELECT text FROM queued').get().text, new RegExp(SPOKEN));
  c.adapter.status[c.adapter.runs[0].id] = { status: 'completed', output: 'ok' };
  await until(() => c.adapter.runs.length === 3);
  assert.match(words(c.adapter.runs[2].input), new RegExp(SPOKEN));
});

test('an app restart after the words went in never runs the brief or sends the files again', async (t) => {
  const c = await serve(t);
  const ref = await c.task('Make the book');
  const id = c.ask.start('', { files: [(await c.voice()).id] });
  await until(() => c.adapter.runs.length === 1);
  await c.send({ ref, text: '', via: 'Ask box', ask: id });
  await until(() => c.adapter.runs.length === 2);
  c.ask.stop();
  const next = c.make();
  t.after(() => next.stop());
  next.resume();
  c.adapter.status[c.adapter.runs[0].id] = { status: 'completed', output: ref };
  await until(() => next.get(id).status === 'done');
  // And with no turn on record at all, start-up still leaves it be.
  c.db.prepare('DELETE FROM task_runs').run();
  c.db.prepare('DELETE FROM queued').run();
  assert.equal(next.resume(), 0);
  assert.equal(c.adapter.runs.length, 2);
  assert.equal(getTask(c.db, ref).turn_pending, null);
});

test('the instructions agree: files never make it a new task, and a chat passes files on', () => {
  for (const files of [true, false]) {
    const p = intakeInstructions('https://app.test', { askId: 'x', files });
    assert.match(p, /An existing task: .*task_message/);
    assert.match(p, /its card stays open, unanswered/);
    assert.doesNotMatch(p, /always becomes a new task/);
  }
  assert.match(intakeInstructions('https://app.test', { files: true }), /having files never makes it a new task/);
  assert.match(chatInstructions({ ref: 'CHAT-1', project: { name: 'P', slug: 'p' } }, 'https://app.test'), /\[Attached files\] list/);
  assert.match(routineChatInstructions({ ref: 'RCHAT-1', title: 'R' }, 'https://app.test'), /\[Attached files\] list/);
  assert.match(processChatInstructions({ ref: 'PCHAT-1', title: 'P' }, 'https://app.test'), /\[Attached files\] list/);
  assert.match(workspaceChatInstructions({ ref: 'WCHAT-1' }, 'https://app.test', { workspace: { name: 'W', slug: 'w' } }), /\[Attached files\] list/);
});
