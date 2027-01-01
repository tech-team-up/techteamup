import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { openDb } from '../src/db.js';

const put = (db, task, text) => Number(db.prepare('INSERT INTO queued (task_id, text, created_at, note) VALUES (?, ?, ?, 0)').run(task, text, Date.now()).lastInsertRowid);
const newTask = (db) => {
  const brand = db.prepare("INSERT INTO brands (key, name) VALUES ('ACM', 'Acme')").run().lastInsertRowid;
  return Number(db.prepare("INSERT INTO tasks (ref, brand_id, title, brief, status, session_id, created_at, updated_at) VALUES ('ACM-1', ?, 'T', 'b', 'working', 's', 1, 1)").run(brand).lastInsertRowid);
};

// A screen acts on a waiting message by its id (Edit, Cancel, Send now). An id used again after its
// message left the queue made a page still showing the old one act on somebody's new message.
test('a waiting message never gets the id of one that left the queue', () => {
  const db = openDb(':memory:');
  const task = newTask(db);
  const first = put(db, task, 'one');
  db.prepare('DELETE FROM queued WHERE id = ?').run(first);
  assert.ok(put(db, task, 'two') > first);
  db.close();
});

test('an older database keeps its waiting messages, and its next id is past every one it used', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queued-ids-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'app.db');
  let db = openDb(file);
  const task = newTask(db);
  // As it was: ids free to be used again, one message waiting and a later one already sent.
  db.exec(`DROP TABLE queued;
    CREATE TABLE queued (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
, steered_run TEXT, note INTEGER NOT NULL DEFAULT 0, author_id INTEGER);
    INSERT INTO queued (id, task_id, text, created_at, steered_run, note, author_id) VALUES (7, ${task}, 'still waiting', 5, 'run_1', 1, 3);
    INSERT INTO sent_now (task_id, queued_id, text, sent_at, how) VALUES (${task}, 2000, 'gone', 6, 'new_run');`);
  const before = db.prepare('SELECT * FROM queued').all().map((r) => ({ ...r, edited_by: null })); // a column added since
  db.close();
  for (let i = 0; i < 2; i++) { // opened again: nothing left to change
    db = openDb(file);
    assert.deepEqual(db.prepare('SELECT * FROM queued').all(), before);
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'queued_task'").get());
    assert.deepEqual(db.pragma('foreign_key_check'), []);
    db.close();
  }
  db = new Database(file);
  const next = put(db, task, 'new');
  assert.ok(next > 2000, `next id ${next}`);
  db.prepare('DELETE FROM queued WHERE id = ?').run(next);
  assert.ok(put(db, task, 'newer') > next);
  db.close();
});
