import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAsk } from '../src/ask.js';
import { createTaskService } from '../src/tasks.js';
import { getTask } from '../src/db.js';
import { setup, quiet, until } from './helpers.js';

const att = { text: '[Attached files]\n- original.png: https://app.test/files/abcdefghijkl', images: ['data:image/jpeg;base64,AAAA'] };
async function fixture(t) {
  const ctx = setup();
  ctx.db.prepare("INSERT OR REPLACE INTO meta (key,value) VALUES ('run_limit','1')").run();
  await ctx.tasks.create({ brand: 'SC', title: 'Unrelated live task', brief: 'Do not disturb', start: false });
  ctx.db.prepare("INSERT INTO task_runs (run_id,task_id,kind,status,created_at) VALUES ('unrelated',?,'start','running',?)").run(getTask(ctx.db, 'SC-1').id, Date.now());
  const tasks = createTaskService({ db: ctx.db, adapter: ctx.adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 5, slotsOn: true });
  const ask = createAsk({ db: ctx.db, adapter: ctx.adapter, baseUrl: 'https://app.test', tasks, attachments: async () => att, log: quiet, pollMs: 5 });
  t.after(() => { ask.stop(); tasks.stop(); ctx.tasks.stop(); });
  return { ...ctx, tasks, ask };
}

test('filed attachment intake finishes while the original task waits for a slot, with durable inline input', async (t) => {
  const { db, adapter, tasks, ask } = await fixture(t);
  const id = ask.start('Fix this image', { files: ['abcdefghijkl'] });
  await until(() => adapter.runs.length === 1);
  await tasks.create({ brand: 'SC', title: 'Fix original image', brief: 'Fix original', start: false });
  adapter.status[adapter.runs[0].id] = { status: 'completed', output: 'SC-2' };
  await until(() => ask.get(id).status === 'done', 500);
  assert.equal(ask.get(id).ref, 'SC-2');
  const pending = JSON.parse(getTask(db, 'SC-2').turn_pending);
  assert.equal(pending.kind, 'start');
  assert.match(pending.input[0].content[0].text, /original.png/);
  assert.equal(pending.input[0].content[1].image_url.url, att.images[0]);
  assert.equal(adapter.runs.length, 1);
});

test('legacy filed Ask resumes attachment handover, not the completed intake or a duplicate task', async (t) => {
  const { db, adapter, tasks, ask } = await fixture(t);
  await tasks.create({ brand: 'SC', title: 'Original', brief: 'Original brief', start: false });
  db.prepare("INSERT INTO asks (id,text,files,started,status,session_id,run_id,ref) VALUES ('legacy','Original request',?,?,'done','original-intake','finished-intake','SC-2')").run('["abcdefghijkl"]', Date.now());
  ask.resume();
  await until(() => !!getTask(db, 'SC-2').turn_pending, 500);
  assert.equal(ask.get('legacy').status, 'done');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM tasks').get().n, 2);
  assert.match(getTask(db, 'SC-2').turn_pending || '', /original.png/);
  assert.equal(adapter.runs.length, 0);
});

test('paused attachment intake is filed and durable without running or lifting the pause', async (t) => {
  const { db, adapter, tasks, ask } = await fixture(t);
  await tasks.create({ brand: 'SC', title: 'Original', brief: 'Original brief', start: false });
  db.prepare("UPDATE tasks SET paused_at = ?, paused_note = 'Alex paused this' WHERE ref = 'SC-2'").run(Date.now());
  db.prepare("INSERT INTO asks (id,text,files,started,status,ref) VALUES ('paused','Original',?,?,'running','SC-2')").run('["abcdefghijkl"]', Date.now());
  ask.resume();
  await until(() => ask.get('paused').status === 'done', 500);
  assert.ok(getTask(db, 'SC-2').paused_at);
  assert.match(getTask(db, 'SC-2').turn_pending || '', /original.png/);
  assert.equal(adapter.runs.length, 0);
});


test('an accepted attachment start survives restart and executes exactly once with its inline image', async (t) => {
  const { db, adapter, tasks, ask } = await fixture(t);
  await tasks.create({ brand: 'SC', title: 'Original', brief: 'Original brief', start: false });
  db.prepare("INSERT INTO asks (id,text,files,started,status,ref) VALUES ('restart','Original',?,?,'running','SC-2')").run('["abcdefghijkl"]', Date.now());
  ask.resume();
  await until(() => ask.get('restart').status === 'done');
  tasks.stop();
  db.prepare("UPDATE task_runs SET status = 'completed' WHERE run_id = 'unrelated'").run();
  const next = createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 5, slotsOn: true });
  t.after(() => next.stop());
  next.resume();
  ask.resume();
  await until(() => adapter.runs.length === 1);
  assert.equal(adapter.runs[0].input[0].content[1].image_url.url, att.images[0]);
  assert.match(adapter.runs[0].input[0].content[0].text, /Original brief/);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM task_runs WHERE task_id = ?").get(getTask(db, 'SC-2').id).n, 1);
  assert.equal(getTask(db, 'SC-2').turn_pending, null);
  assert.equal(db.prepare('SELECT kind FROM task_runs WHERE task_id = ?').get(getTask(db, 'SC-2').id).kind, 'start');
  assert.equal(adapter.runs[0].author, null);
});
