// Two ways the app froze reading its database.
//  - POST /mcp (24 s on a busy disk): an agent's task_list read the whole tasks table.
//    A tag (or brand) list found every task with the tag, worked out each one's cost, helpers and
//    questions, sorted them and kept 50 (18 MB from disk for one busy workspace), and a search
//    read every task's brief for LIKE '%text%' (21 MB, the freeze's call matched nothing).
//  - A task page refresh (GET /t/:ref/partial): a task with an attached scheduled check read every run the job
//    ever had on each refresh (started_at * 1000 >= ? kept the index to the job alone) and linked and
//    rendered all 8,210 runs since it was attached.
// These build a large closed history, empty SQLite's cache and count what each call reads from the
// file (the process's read counter, Linux only): it has to follow what is shown, not the history.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, importSeed, listTasks, ensureTag, SEARCH_SHORT } from '../src/db.js';
import { checkRuns, CHECK_RUNS_SHOWN } from '../src/workers.js';
import { taskListArgs } from '../src/mcp.js';
import { setupRuns, taskUsage } from '../src/runs.js';
import { ingestHistory } from '../src/tokens.js';
import { checkEntries } from '../src/views.js';
import { seed } from './helpers.js';

const LINUX = fs.existsSync('/proc/self/io');
const PAGE = 4096;

function readsOf(db, fn) {
  const io = () => Number(/rchar: ([0-9]+)/.exec(fs.readFileSync('/proc/self/io', 'utf8'))[1]);
  db.pragma('cache_size = 0'); // drops every page SQLite holds
  db.pragma('cache_size = -200000');
  const r0 = io();
  const out = fn();
  return { out, pages: Math.round((io() - r0) / PAGE) };
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-listreads-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = openDb(path.join(dir, 'db.sqlite'));
  importSeed(db, seed);
  const brand = db.prepare('SELECT id FROM brands ORDER BY id LIMIT 1').get().id;
  const common = ensureTag(db, 'Busy work', 'work');
  const rare = ensureTag(db, 'Rare work', 'work');
  const now = Date.now();
  const ins = db.prepare("INSERT INTO tasks (ref, brand_id, title, brief, summary, status, created_at, updated_at, run_key) VALUES (?, ?, ?, ?, ?, 'done', ?, ?, ?)");
  const tag = db.prepare('INSERT INTO task_tags (task_id, tag_id) VALUES (?, ?)');
  const wide = `lorem to ${'x'.repeat(2600)}`;
  db.transaction(() => {
    for (let i = 0; i < 6000; i++) {
      const at = now - 40 * 86400_000 + i * 1000;
      const id = Number(ins.run(`OLD-${i}`, brand, `Old task ${i}`, wide, wide, at, at, i % 2 ? `run:${i}` : null).lastInsertRowid);
      tag.run(id, common.id);
      if (i % 2 === 0 && i < 40) tag.run(id, rare.id);
    }
  })();
  return { db, brand, common, rare, now };
}

test('a task list by tag reads the tasks it shows, not every task with the tag', { skip: !LINUX && 'needs /proc/self/io' }, (t) => {
  const { db, common, rare } = fixture(t);
  const busy = readsOf(db, () => listTasks(db, { tags: [common.name], runs: false, limit: 50 }));
  assert.equal(busy.out.length, 50);
  assert.equal(busy.out[0].ref, 'OLD-5998', 'newest first');
  assert.ok(busy.pages < 400, `a list of 50 by a tag on 6,000 tasks read ${busy.pages} pages`);
  const few = readsOf(db, () => listTasks(db, { tags: [rare.name], runs: false, limit: 50 }));
  assert.equal(few.out.length, 20);
  assert.ok(few.pages < 400, `a list by a rare tag read ${few.pages} pages`);
  const done = readsOf(db, () => listTasks(db, { tags: [rare.name], status: 'done', runs: false, limit: 50 }));
  assert.equal(done.out.length, 20);
  assert.ok(done.pages < 400, `a Done list by a rare tag read ${done.pages} pages`);
});

test('a search reads its index, not every brief', { skip: !LINUX && 'needs /proc/self/io' }, (t) => {
  const { db, brand } = fixture(t);
  const none = readsOf(db, () => listTasks(db, { query: 'kettle descaling', runs: false, limit: 50 }));
  assert.equal(none.out.length, 0);
  assert.ok(none.pages < 100, `a search that matched nothing read ${none.pages} pages`);
  const every = readsOf(db, () => listTasks(db, { query: 'lorem', runs: false, limit: 50 }));
  assert.equal(every.out.length, 50);
  assert.ok(every.pages < 600, `a search that matched every task read ${every.pages} pages`);

  // It finds what LIKE '%text%' found: ref, title, summary or brief, any case, part of a word; and
  // follows edits and deletes.
  const id = Number(db.prepare("INSERT INTO tasks (ref, brand_id, title, brief, summary, status, created_at, updated_at) VALUES ('KIT-7', ?, 'Kitchen', 'Descale the kettle', 'Booked', 'working', ?, ?)").run(brand, Date.now(), Date.now()).lastInsertRowid);
  const refs = (query) => listTasks(db, { query, runs: false }).map((x) => x.ref);
  assert.deepEqual(refs('DESCAL'), ['KIT-7']);
  assert.deepEqual(refs('kit-7'), ['KIT-7']);
  assert.deepEqual(refs('itche'), ['KIT-7']);
  assert.deepEqual(refs('booked'), ['KIT-7']);
  db.prepare("UPDATE tasks SET brief = 'Clean the fridge', summary = 'Done' WHERE id = ?").run(id);
  assert.deepEqual(refs('descal'), []);
  assert.deepEqual(refs('fridge'), ['KIT-7']);
  db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
  assert.deepEqual(refs('fridge'), []);
  // The index still matches the tasks after the edits (FTS5 checks it against the table).
  assert.doesNotThrow(() => db.prepare("INSERT INTO tasks_text(tasks_text, rank) VALUES ('integrity-check', 1)").run());
});

test('a two-letter search finds the whole word, from its index and not every brief', { skip: !LINUX && 'needs /proc/self/io' }, (t) => {
  const { db, brand, now } = fixture(t);
  const none = readsOf(db, () => listTasks(db, { query: 'QA', runs: false, limit: 50 }));
  assert.equal(none.out.length, 0);
  assert.ok(none.pages < 100, `a two-letter search that matched nothing read ${none.pages} pages`);
  const every = readsOf(db, () => listTasks(db, { query: 'to', runs: false, limit: 50 }));
  assert.equal(every.out.length, 50);
  assert.ok(every.pages < 600, `a two-letter word in every task read ${every.pages} pages`);

  const ins = db.prepare("INSERT INTO tasks (ref, brand_id, title, brief, summary, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'working', ?, ?)");
  const add = (ref, title, brief, summary, n) => Number(ins.run(ref, brand, title, brief, summary, now + n, now + n).lastInsertRowid);
  const inTitle = add('KIT-1', 'Website QA', 'Check it', 'Booked', 1);
  add('KIT-2', 'Kitchen', 'Is there a (qa) step?', 'Booked', 2);
  add('KIT-3', 'Forms', 'The T2 return', 'QA: passed', 3);
  add('KIT-4', 'Flights to Qatar', 'Not that word', 'Iraqa', 4);
  const refs = (query) => listTasks(db, { query, runs: false }).map((x) => x.ref);
  assert.deepEqual(refs('QA'), ['KIT-3', 'KIT-2', 'KIT-1'], 'title, brief or summary, any case, whole words, newest first');
  assert.deepEqual(refs(' t2 '), ['KIT-3']);
  // It follows edits and deletes.
  db.prepare("UPDATE tasks SET title = 'Website HR' WHERE id = ?").run(inTitle);
  assert.deepEqual(refs('qa'), ['KIT-3', 'KIT-2']);
  assert.deepEqual(refs('hr'), ['KIT-1']);
  db.prepare('DELETE FROM tasks WHERE id = ?').run(inTitle);
  assert.deepEqual(refs('hr'), []);
  assert.doesNotThrow(() => db.prepare("INSERT INTO tasks_words(tasks_words, rank) VALUES ('integrity-check', 1)").run());
  // What it can't look up is refused, never answered with nothing: one character, two that are no
  // word, and two of a script written without spaces between words.
  for (const query of ['a', 'c#', '--', '東京']) assert.throws(() => listTasks(db, { query }), { message: SEARCH_SHORT });
});

test('tasks from before the word index are found once the app has started again', (t) => {
  const { db, brand, now } = fixture(t);
  db.prepare("INSERT INTO tasks (ref, brand_id, title, status, created_at, updated_at) VALUES ('KIT-5', ?, 'QA list', 'done', ?, ?)").run(brand, now, now);
  db.exec('DROP TRIGGER tasks_words_ai; DROP TRIGGER tasks_words_ad; DROP TRIGGER tasks_words_au; DROP TABLE tasks_words');
  const again = openDb(db.name);
  t.after(() => again.close());
  assert.deepEqual(listTasks(again, { query: 'QA' }).map((x) => x.ref), ['KIT-5']);
});

test('task_list tags name a project or are refused by name, never answered with nothing', (t) => {
  const { db } = fixture(t);
  db.prepare("INSERT INTO projects (brand_id, name, slug, created_at, updated_at) VALUES ((SELECT id FROM brands ORDER BY id LIMIT 1), 'Big App', 'big-app', 0, 0)").run();
  assert.equal(taskListArgs(db, { tags: ['Big App'] }).project, 'Big App');
  assert.deepEqual(taskListArgs(db, { tags: ['Big App'] }).tags, []);
  assert.deepEqual(taskListArgs(db, { tags: 'Busy work' }).tags, ['Busy work']);
  assert.throws(() => taskListArgs(db, { tags: ['No Such Thing'] }), /No tag or project called "No Such Thing"/);
});

test('an attached check shows its newest runs and reads only those', { skip: !LINUX && 'needs /proc/self/io' }, (t) => {
  const { db } = fixture(t);
  const nowSec = Date.now() / 1000;
  const run = db.prepare('INSERT INTO cron_runs (session_id, cron_job_id, started_at, ended_at, checked, final_text) VALUES (?, ?, ?, ?, 1, ?)');
  db.transaction(() => {
    for (let i = 0; i < 9000; i++) run.run(`busy_${i}`, 'busyjob', nowSec - (9000 - i) * 300, nowSec - (9000 - i) * 300 + 20, i % 50 ? '[SILENT]' : `Found ${i}\n${'detail '.repeat(60)}`);
    for (let i = 0; i < 9000; i++) run.run(`other_${i}`, 'otherjob', nowSec - (9000 - i) * 300, nowSec - (9000 - i) * 300 + 20, 'x'.repeat(400));
  })();
  // Attached 28 days ago: about 8,000 runs since.
  const w = { source_id: 'busyjob', started_at: Date.now() - 28 * 86400_000, n: 1 };
  const got = readsOf(db, () => checkRuns(db, w));
  assert.equal(got.out.runs.length, CHECK_RUNS_SHOWN);
  assert.equal(got.out.earlier, true);
  assert.equal(got.out.runs.at(-1).session_id, 'busy_8999', 'ends with the newest');
  assert.ok(got.out.runs[0].started_at < got.out.runs[1].started_at, 'oldest first');
  assert.ok(got.pages < 60, `the task page's check runs read ${got.pages} pages`);
  // A check attached since a few runs lists all of them, with nothing earlier.
  const recent = checkRuns(db, { source_id: 'busyjob', started_at: (nowSec - 1000) * 1000, n: 1 });
  assert.equal(recent.runs.length, 3);
  assert.equal(recent.earlier, false);
});

test('run times in seconds are never multiplied in SQL to compare with ms (it keeps the index to the job)', () => {
  const bad = [];
  for (const f of fs.readdirSync('src').filter((x) => x.endsWith('.js'))) {
    fs.readFileSync(path.join('src', f), 'utf8')
      .split('\n')
      .forEach((l, i) => {
        if (/\b(SELECT|JOIN|WHERE|AND)\b.*started_at \* 1000 *[<>]=?/.test(l)) bad.push(`src/${f}:${i + 1}`);
      });
  }
  assert.deepEqual(bad, []);
});

test('a task page adds up its busy check\'s usage from an index, not every run', { skip: !LINUX && 'needs /proc/self/io' }, (t) => {
  const { db, brand, now } = fixture(t);
  setupRuns(db);
  const nowSec = now / 1000;
  const task = Number(db.prepare("INSERT INTO tasks (ref, brand_id, title, status, created_at, updated_at) VALUES ('BUSY-9', ?, 'Watch it', 'done', ?, ?)").run(brand, now, now).lastInsertRowid);
  db.prepare("INSERT INTO workers (task_id, n, kind, source_id, title, status, started_at, created_at) VALUES (?, 1, 'cron_job', 'busyjob', 'Busy check', 'scheduled', ?, ?)").run(task, now - 28 * 86400_000, now - 28 * 86400_000);
  const run = db.prepare("INSERT INTO runs (session_id, agent, source, title, job_id, started_at, ended_at, msgs, state, tokens, cost, usage_json) VALUES (?, 'main', 'cron', ?, ?, ?, ?, 4, 'completed', 100, 0.01, ?)");
  const detail = JSON.stringify({ calls: Array.from({ length: 12 }, (_, i) => ({ model: 'm', inp: i, outp: i, note: 'x'.repeat(40) })) });
  db.transaction(() => {
    for (let i = 0; i < 9000; i++) {
      run.run(`b_${i}`, `Busy run ${i}`, 'busyjob', nowSec - (9000 - i) * 300, nowSec - (9000 - i) * 300 + 20, detail);
      run.run(`o_${i}`, `Other run ${i}`, 'otherjob', nowSec - (9000 - i) * 300, nowSec - (9000 - i) * 300 + 20, detail);
    }
  })();
  const got = readsOf(db, () => taskUsage(db, task));
  assert.equal(got.out.checks.runs, 28 * 288, 'every run since it was attached is counted');
  assert.ok(Math.abs(got.out.checks.cost - 28 * 288 * 0.01) < 1e-6);
  assert.ok(got.pages < 150, `the attached check's usage read ${got.pages} pages`);
});

test('the usage sync retries unattributed sessions without rewriting them', (t) => {
  const { db, brand, now } = fixture(t);
  const sessions = {};
  for (let i = 0; i < 300; i++) sessions[`oneshot_${i}`] = { source: 'cli', started_at: now / 1000 - 3600 + i, ended_at: now / 1000 - 3000 + i };
  ingestHistory(db, { sessions, rows: [] }, now);
  const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
  // A later sync reads the same untitled sessions again: nothing about them changed, so nothing is written.
  let before = changes();
  ingestHistory(db, { sessions, rows: [] }, now + 130_000);
  assert.equal(changes() - before, 0, 'unchanged sessions are not rewritten');
  // A title that has arrived since is written, and that session is attributed again.
  before = changes();
  ingestHistory(db, { sessions: { oneshot_3: { ...sessions.oneshot_3, title: 'Run 3' } }, rows: [] }, now + 195_000);
  assert.equal(changes() - before, 2);
  assert.equal(db.prepare("SELECT title FROM token_sessions WHERE id = 'oneshot_3'").get().title, 'Run 3');
  // One becomes a task's session: that one is written, with its task.
  const task = Number(db.prepare("INSERT INTO tasks (ref, brand_id, title, status, session_id, created_at, updated_at) VALUES ('KIT-9', ?, 'K', 'working', 'oneshot_7', ?, ?)").run(brand, now, now).lastInsertRowid);
  before = changes();
  ingestHistory(db, { sessions: {}, rows: [] }, now + 260_000);
  assert.equal(changes() - before, 1);
  assert.equal(db.prepare("SELECT task_id FROM token_sessions WHERE id = 'oneshot_7'").get().task_id, task);
});

test('a task page looks up run links only for the check runs it shows as links', () => {
  const runs = Array.from({ length: 500 }, (_, i) => ({ session_id: `s${i}`, started_at: 1_790_000_000 + i * 300, checked: 1, final_text: i === 100 || i === 400 ? `Found ${i}` : '[SILENT]' }));
  runs.push({ session_id: 'live', started_at: 1_790_000_000 + 500 * 300, checked: 0, final_text: '' });
  const asked = [];
  const out = checkEntries(runs, (r) => (asked.push(r.session_id), `/runs/${r.session_id}`));
  assert.deepEqual(asked, ['s100', 's400', 'live']);
  assert.ok(out.some((e) => e.html.includes('/runs/s400')));
});
