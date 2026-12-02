import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLater, sendAt, ukLocalValue } from '../src/later.js';
import { createAsk } from '../src/ask.js';
import { openDb, importSeed } from '../src/db.js';
import { setup, quiet, seed, fakeAgent, until } from './helpers.js';

const at = Date.parse('2026-10-28T12:00:00Z');
test('send later reads UK dates independently of browser/server timezone, including BST and clock changes', () => {
  assert.equal(sendAt('2026-07-15T09:00', Date.parse('2026-07-14T12:00Z')), Date.parse('2026-07-15T08:00Z'));
  assert.equal(sendAt('2026-12-15T09:00', at), Date.parse('2026-12-15T09:00Z'));
  assert.equal(ukLocalValue(Date.parse('2026-07-15T08:00Z')), '2026-07-15T09:00');
  assert.throws(() => sendAt('2027-03-28T01:30', at), /clocks change/);
  assert.throws(() => sendAt('2027-10-31T01:30', Date.parse('2027-10-30T00:00Z')), /clocks change/);
  assert.throws(() => sendAt('2027-02-30T12:00', at), /clocks change/);
  for (const value of ['', 'nonsense', '2026-10-27T10:00', NaN]) assert.throws(() => sendAt(value, at));
});

test('pending asks persist across DB reopen; no intake/task before due; edit and cancel; overlapping ticks send once', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'later-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let db = openDb(path.join(dir, 'app.db'));
  importSeed(db, seed);
  let later = createLater({ db, log: quiet });
  const held = later.add({ text: 'Original', at: at + 120000, nowMs: at });
  const cancelled = later.add({ text: 'Never send', at: at + 120000, nowMs: at });
  later.edit(held.id, { text: 'Changed', at: at + 180000 }, at);
  later.cancel(cancelled.id);
  assert.equal(db.prepare('SELECT count(*) n FROM tasks').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM asks').get().n, 0);
  db.close();
  db = openDb(path.join(dir, 'app.db'));
  const adapter = fakeAgent();
  const ask = createAsk({ db, adapter, baseUrl: 'https://test', log: quiet });
  t.after(() => ask.stop());
  later = createLater({ db, ask, log: quiet });
  assert.equal(later.asks(at).length, 1);
  assert.equal(later.asks(at)[0].text, 'Changed');
  assert.equal(await later.tick(at + 179999), 0);
  await Promise.all([later.tick(at + 180000), later.tick(at + 180000)]);
  await until(() => adapter.runs.length === 1);
  assert.equal(adapter.runs[0].input, 'Changed');
  assert.equal(db.prepare('SELECT count(*) n FROM asks').get().n, 1);
  assert.throws(() => later.edit(held.id, { text: 'Too late' }), /already been sent/);
  assert.throws(() => later.cancel(held.id), /already been sent/);
  // Crash after ask insertion but before its later record was marked sent: recover finds it.
  db.prepare("UPDATE later SET status='sending', ask_id=NULL WHERE id=?").run(held.id);
  await later.recover();
  assert.equal(db.prepare('SELECT count(*) n FROM asks').get().n, 1);
  assert.equal(later.get(held.id).ask_id, `later-${held.id}`);
});

test('scheduled task messages are held, sent with attachments, and replay safely even after queue consumption', async (t) => {
  const { db, tasks, adapter } = setup();
  t.after(() => tasks.stop());
  const task = await tasks.create({ brand: 'SYS', title: 'Scheduled message', brief: 'Original', start: false });
  const later = createLater({ db, tasks, log: quiet, attachments: async () => ({ text: '[Attached files] proof.txt', images: [] }) });
  const held = later.add({ kind: 'message', ref: task.ref, text: 'Follow up', files: [{ id: 'file1', name: 'proof.txt' }], at: Date.now() + 120000 });
  assert.equal(adapter.runs.length, 0);
  assert.equal(tasks.queuedFor(task.id).length, 0);
  await later.sendNow(held.id);
  await until(() => adapter.runs.length === 1);
  assert.match(adapter.runs[0].input, /Follow up/);
  assert.match(adapter.runs[0].input, /proof.txt/);
  assert.equal(later.forTask(task.id).length, 0);
  // This is the crash window: acceptance committed, but the sender did not record success.
  db.prepare("UPDATE later SET status='sending', seen=0 WHERE id=?").run(held.id);
  await later.recover();
  assert.equal(later.get(held.id).status, 'sent');
  assert.equal(tasks.queuedFor(task.id).length, 0);
  assert.equal(adapter.runs.length, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM message_receipts').get().n, 1);
});

test('restart before task acceptance delivers rather than mistaking unrelated updates for delivery', async (t) => {
  const { db, tasks, adapter } = setup();
  t.after(() => tasks.stop());
  const task = await tasks.create({ brand: 'SYS', title: 'Recovery', brief: 'Original', start: false });
  const later = createLater({ db, tasks, log: quiet });
  const held = later.add({ kind: 'message', ref: task.ref, text: 'Must reach the task', at: Date.now() + 120000 });
  db.prepare("UPDATE later SET status='sending', fired_at=? WHERE id=?").run(Date.now() - 1000, held.id);
  db.prepare('UPDATE tasks SET updated_at=? WHERE id=?').run(Date.now(), task.id);
  await later.recover();
  await until(() => adapter.runs.length === 1);
  assert.match(adapter.runs[0].input, /Must reach the task/);
});

test('normal send-now remains immediate and does not create a scheduled record', async (t) => {
  const { db, tasks, adapter } = setup();
  t.after(() => tasks.stop());
  const later = createLater({ db, tasks, log: quiet });
  const task = await tasks.create({ brand: 'SYS', title: 'Immediate', brief: 'Original', start: false });
  await tasks.message(task.ref, 'Send now');
  await until(() => adapter.runs.length === 1);
  assert.match(adapter.runs[0].input, /Send now/);
  assert.equal(later.asks().length, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM later').get().n, 0);
});
