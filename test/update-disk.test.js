// A one-row task update must not wait on the disk on the app's one thread: once the
// database is warm it reads nothing from the file, long values included, and it is one commit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { importSeed, openDb } from '../src/db.js';
import { warmDb } from '../src/dbcache.js';
import { cachedReads } from '../src/cachedreads.js';
import { createTaskService } from '../src/tasks.js';
import { fakeAgent, quiet, seed, settling } from './helpers.js';

const linux = fs.existsSync('/proc/thread-self/io');
// This thread's read system calls: every page SQLite doesn't hold itself is one pread64.
const readCalls = () => Number(/syscr:\s*(\d+)/.exec(fs.readFileSync('/proc/thread-self/io', 'utf8'))[1]);

async function withTasks(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-update-disk-'));
  const file = path.join(dir, 'app.db');
  const db = openDb(file);
  // As live: the app's connection never checkpoints (the walsync worker does, off this thread).
  db.pragma('wal_autocheckpoint = 0');
  try {
    importSeed(db, seed);
    const tasks = settling(createTaskService({ db, adapter: fakeAgent(), telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 3_600_000 }));
    // Tasks with long texts, as live: a brief of tens of KB spills onto overflow pages.
    const refs = [];
    for (let i = 0; i < 6; i++) {
      const t = await tasks.create({ title: `Long task ${i}`, brief: `Brief ${i}: ${'all the detail of the request '.repeat(1500)}`, brand: seed.brands[0].key, start: false });
      refs.push(t.ref);
      tasks.update(t.ref, { status: 'needs_you', needs: 'Check it', context: `Context ${i}: ${'the full email and figures '.repeat(800)}`, action: 'Send the email' });
    }
    // As live: the checkpoint worker's own connection copies the WAL into the database, and the app's
    // next write starts the WAL again, so the tasks' pages are read from the database file, not the WAL.
    const worker = new Database(file, { fileMustExist: true });
    worker.pragma('wal_checkpoint(PASSIVE)');
    worker.close();
    db.prepare("UPDATE tasks SET updated_at = updated_at WHERE id = (SELECT MIN(id) FROM tasks)").run();
    assert.ok(fs.statSync(`${file}-wal`).size < 64 * 1024, 'the WAL started again');
    await fn({ db, file, tasks, refs });
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Opening a file database builds (if a compiler is there) and loads native/cachedreads.c.
const dir0 = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-update-disk-'));
openDb(path.join(dir0, 'a.db')).close();
fs.rmSync(dir0, { recursive: true, force: true });
const noCompiler = cachedReads()?.missing && `this machine can't build the extension: ${cachedReads().reason}`;

test('cached reads: the extension is built and loaded for file databases', { skip: noCompiler }, () => {
  const s = cachedReads();
  assert.equal(s?.active, true, `long values would be read from the file: ${s?.reason}`);
});

test('a task update reads nothing from the file once the database is warm, long values included', { skip: (!linux && 'needs /proc/thread-self/io') || noCompiler }, async () => {
  await withTasks(async ({ db, tasks, refs }) => {
    const warm = await warmDb(db);
    assert.equal(warm.skipped, '');
    let i = 0;
    const before = readCalls();
    for (const ref of refs) {
      tasks.update(ref, { summary: `Still going ${i++}` });
      tasks.update(ref, { status: 'needs_you', needs: 'Choose one', context: `New context ${i} ${'x'.repeat(9000)}`, options: ['A', 'B'] });
      tasks.update(ref, { status: 'working', summary: `Back to work ${i}` });
    }
    // (each count also takes in this test's own reads of /proc: two per check)
    const reads = readCalls() - before - 1;
    assert.ok(reads <= 2, `${refs.length * 3} task updates read the database file ${reads} times`);
  });
});

// Commit frames (a non-zero "size after commit" in the frame header) the WAL gained since offset.
function commitsSince(file, offset, pageSize) {
  const wal = fs.readFileSync(`${file}-wal`);
  let commits = 0;
  for (let at = Math.max(offset, 32); at + 24 + pageSize <= wal.length; at += 24 + pageSize) if (wal.readUInt32BE(at + 4) > 0) commits++;
  return commits;
}

test('a task update is one commit, not one per field', async () => {
  await withTasks(async ({ db, file, tasks, refs }) => {
    // (no checkpoint in the test: the WAL only grows, so its new frames are the update's)
    const pageSize = db.pragma('page_size', { simple: true });
    for (const args of [{ summary: 'A new line' }, { status: 'needs_you', needs: 'Approve it', context: 'All of it', action: 'Do it' }, { status: 'review', summary: 'Done', result: 'Delivered', purpose: 'For the test' }, { status: 'working', summary: 'Again' }]) {
      const offset = fs.statSync(`${file}-wal`).size;
      tasks.update(refs[0], args);
      assert.equal(commitsSince(file, offset, pageSize), 1, `update ${JSON.stringify(Object.keys(args))}`);
    }
  });
});
