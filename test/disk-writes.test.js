// Creating, writing, moving or deleting a file waits for the disk's journal, and the journal is shared with
// everything else on that disk: on a busy host one two-byte file beside a thumbnail held the app's one
// thread, and so every page and call, for 1.2 s. Each earlier fix moved the write that had frozen it and
// nothing stopped the next one being added, so the first test here refuses new ones.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import sharp from 'sharp';
import { createAgentKeys } from '../src/agentkeys.js';
import { openDb } from '../src/db.js';
import { createFiles, localFetcher } from '../src/files.js';
import { GATED_SCHEMA, recordFile } from '../src/gated.js';
import { quiet } from './helpers.js';

const WRITES = ['writeFileSync', 'writeSync', 'writevSync', 'appendFileSync', 'renameSync', 'rmSync', 'rmdirSync', 'unlinkSync', 'mkdirSync', 'mkdtempSync', 'copyFileSync', 'cpSync', 'truncateSync', 'ftruncateSync', 'symlinkSync', 'linkSync', 'chmodSync', 'fchmodSync', 'chownSync', 'utimesSync', 'futimesSync', 'fsyncSync', 'fdatasyncSync'];

// What is left, how many there are in each file, and when they run. Start-up and shutdown only: nothing a page, a
// call or a timer can reach. A file that needs one while the app serves uses fs.promises (src/drop.js deletes).
const ALLOWED = {
  'bridge.js': [2, 'the folder for shared ssh connections, made as the app starts'],
  'cachedreads.js': [3, 'building the read cache extension, before the database is opened'],
  'db.js': [1, 'the folder of a new database, before it is opened'],
  'filemodes.js': [1, 'making the data private, at start-up'],
  'files.js': [1, 'its own folders, at start-up'],
  'firstrun.js': [3, 'the keys and setup code of a new install, before it has an owner'],
  'memprotect.js': [1, 'a thread name, in /proc, which is not a disk'],
  'operator.js': [1, 'a socket left by a crash, at start-up'],
  'ramdb.js': [19, 'moving the database in and out of memory, before it is opened'],
  'secretbox.js': [3, 'the encryption key of a new install, at start-up'],
  'skillfiles.js': [1, 'its own folder, at start-up'],
  'stall.js': [1, 'a thread name, in /proc, which is not a disk'],
};
// Opening a database file is guarded too: SQLite holds one lock for the whole process while it opens, makes or
// removes some of its files, so a second database on a slow disk holds up the app's own.
const DATABASES = {
  'cachedreads.js': [1, 'in memory only'],
  'db.js': [1, "the app's own"],
  'dbwarmworker.js': [1, "the app's own, read by a worker"],
  'ownerworker.js': [1, "the app's own, read by a worker"],
  'ramdb.js': [1, 'before the app opens its own'],
  'routinecostworker.js': [1, "the app's own, read by a worker"],
  'search.js': [1, "the app's own, read by a worker"],
  'stall.js': [1, 'in memory only'],
  'usageworker.js': [1, "the app's own, read by a worker"],
  'walsync.js': [1, 'the empty one beside a database in memory that holds the lock, as the app stops'],
};
// These are processes of their own, so nothing they wait for holds the app.
const OTHER_PROCESS = ['walsyncworker.js', 'spawnerchild.js'];

const src = new URL('../src/', import.meta.url).pathname;
const code = (f) => fs.readFileSync(path.join(src, f), 'utf8').replace(/^\s*\/\/.*$/gm, '');
const times = (re) => (text) => (text.match(re) || []).length;
const writes = times(new RegExp(`\\b(?:${WRITES.join('|')})\\s*\\(|\\bopenSync\\s*\\((?![^\\n]*(?:'r'|O_RDONLY))`, 'g'));
const opens = times(/\bnew Database\s*\(/g);

test('nothing the app serves with writes, moves or deletes a file on its own thread', () => {
  const files = fs.readdirSync(src, { recursive: true }).filter((f) => f.endsWith('.js') && !OTHER_PROCESS.includes(f));
  const check = (list, of, say) => {
    const found = Object.fromEntries(files.map((f) => [f, of(code(f))]).filter(([, n]) => n));
    assert.deepEqual(found, Object.fromEntries(Object.entries(list).map(([f, [n]]) => [f, n])), say);
  };
  check(ALLOWED, writes, 'a file is written, moved or deleted on the app’s thread: use fs.promises (src/drop.js to delete). Only what runs before the app serves, or as it stops, goes in the list');
  check(DATABASES, opens, 'a database is opened inside the app: one on disk can hold up every write to the app’s own (walsyncworker.js). Open it in a process of its own');
});

// Runs fn and returns the synchronous writes the app's own code made meanwhile.
async function writesDuring(fn) {
  const seen = [];
  const real = {};
  const reading = (flags) => flags === undefined || flags === 'r' || (typeof flags === 'number' && flags % 4 === 0);
  for (const k of [...WRITES, 'openSync']) {
    real[k] = fs[k];
    fs[k] = (...a) => {
      const by = new Error().stack.split('\n').find((l) => l.includes('/src/'));
      if (by && !(k === 'openSync' && reading(a[1]))) seen.push(`${k} ${path.basename(String(a[0]))} ${by.trim()}`);
      return real[k](...a);
    };
  }
  try {
    await fn();
  } finally {
    Object.assign(fs, real);
  }
  return seen;
}
const until = async (ok) => {
  for (let i = 0; i < 200 && !ok(); i++) await sleep(20);
  assert.ok(ok());
};

test('pictures, uploads, keys and the approvals record are written off the app’s thread', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-writes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const work = path.join(dir, 'work');
  fs.mkdirSync(work);
  const db = openDb(path.join(dir, 'app.db'));
  t.after(() => db.close());
  const files = createFiles({ db, dir: path.join(dir, 'files'), fetcher: localFetcher({ roots: [work] }), log: quiet });
  const at = (n) => path.join(work, n);
  await sharp({ create: { width: 800, height: 600, channels: 3, background: '#cc2244' } }).png().toFile(at('red.png'));
  await sharp({ create: { width: 90, height: 90, channels: 3, background: '#ffffff' } }).png().toFile(at('white.png'));
  fs.writeFileSync(at('broken.png'), 'not a picture');
  db.exec(GATED_SCHEMA);
  const line = db.prepare("INSERT INTO gated_log (at, what, prev, seal) VALUES (1, ?, '', ?)");
  const record = path.join(dir, 'approvals.jsonl');
  const ship = recordFile(db, record);
  const keys = createAgentKeys({ dir, db, mcp: 'old' });
  const list = ['white.png', 'broken.png', 'red.png'].map((n, i) => ({ type: 'path', path: at(n), ts: 9 - i, from: 'assistant' }));
  let shown;
  let upload;
  const wrote = await writesDuring(async () => {
    shown = await files.latestImages(list);
    await files.latestImages(list); // as remembered
    upload = await files.saveUpload({ name: 'note.txt', stream: Readable.from([Buffer.from('hello')]), taskId: null });
    await assert.rejects(files.saveUpload({ name: 'big.txt', stream: Readable.from([Buffer.from('hello')]), taskId: null, maxBytes: 2 }), /too large/);
    assert.equal(files.discard(upload.id), true);
    // Many at once: still one line each, in the record's order.
    for (let i = 1; i <= 30; i++) {
      line.run(`{"n":${i}}`, `s${i}`);
      ship();
    }
    await ship();
    await Promise.all([keys.reissue('mcp'), keys.reissue('mcp')]);
    await until(() => !fs.existsSync(upload.path));
  });
  assert.deepEqual(wrote, []);
  assert.deepEqual(shown.map((id) => files.row(id).name), ['broken.png', 'red.png'], 'the plain white one is left out');
  assert.ok(fs.readFileSync(files.row(shown[1]).cached).equals(fs.readFileSync(at('red.png'))), 'the copy is whole');
  assert.deepEqual(fs.readFileSync(record, 'utf8').trim().split('\n').map((l) => JSON.parse(l).id), Array.from({ length: 30 }, (_, i) => i + 1));
  assert.equal(fs.readFileSync(path.join(dir, 'mcp.token'), 'utf8').trim(), keys.mcp(), 'the key on disk is the one in use');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'files', 'uploads')), []);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'files', 'thumbs')).filter((f) => f.startsWith('.')), [], 'no half-made picture is left');
});
