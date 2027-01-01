// One search over everything, answering as the owner types. Typos and part-words still
// find things; an exact ref or title comes first, then titles with every word, then text; open and
// recent tasks before old ones, routine runs last; notes, questions and the owner's messages are
// searched too and the index follows every change by itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, importSeed } from '../src/db.js';
import { createSearch, editDistance, highlights, snippet, wordScore } from '../src/search.js';
import { resultsHtml, markTitle } from '../public/searchrows.js';
import { seed, threadMs, until } from './helpers.js';

const DAY = 86400_000;
const NOW = Date.UTC(2026, 11, 1, 12);

function make() {
  const db = openDb(':memory:');
  importSeed(db, seed);
  const brand = (k) => db.prepare('SELECT id FROM brands WHERE key = ?').get(k).id;
  let n = 0;
  const add = (key, title, { brief = '', summary = '', status = 'done', ago = 30, run = false } = {}) => {
    n += 1;
    const ref = run ? `RUN-${n}` : `${key}-${n}`;
    const at = NOW - ago * DAY;
    const id = db
      .prepare('INSERT INTO tasks (ref, brand_id, title, brief, summary, status, created_at, updated_at, run_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ref, brand(key), title, brief, summary, status, at, at, run ? `run-${n}` : null).lastInsertRowid;
    return { id, ref };
  };
  return { db, add, brand };
}
const titles = (r) => r.results.map((x) => x.title);

test('words: typos, swaps and the start of a word match; short and numeric words must be right', () => {
  assert.equal(editDistance('stnad', 'stand'), 1); // two letters swapped
  assert.equal(editDistance('grenwich', 'greenwich'), 1);
  assert.ok(wordScore('neur', 'neuronwriter') >= 0.8, 'the start of a word');
  assert.ok(wordScore('nueronwriter', 'neuronwriter') > 0, 'a typo in a long word');
  assert.ok(wordScore('grenwi', 'greenwich') > 0, 'a typo in the start of a word');
  assert.equal(wordScore('cat', 'cut'), 0, 'three letters must be typed right');
  assert.equal(wordScore('1027', '1028'), 0, 'numbers must be typed right');
});

test('ranking: exact ref, then titles with every word, then text; open and recent first; runs last', () => {
  const { db, add } = make();
  const old = add('SC', 'Harbour Coffee catalogue PDF', { ago: 90 });
  const open = add('SC', 'More links for Harbour Coffee', { status: 'working', ago: 1 });
  add('HC', 'Weekly report', { brief: 'Mentions Harbour Coffee once in the brief.', ago: 1 });
  add('SC', 'Harbour Coffee link check · Tue 1 Dec 12:02', { run: true, ago: 0 });
  const s = createSearch({ db, workerVocab: false });
  const r = s.search('harbour coffee', { now: NOW });
  const t = titles(r);
  assert.ok(t.indexOf('More links for Harbour Coffee') < t.indexOf('Harbour Coffee catalogue PDF'), 'open and recent before old');
  assert.ok(t.indexOf('Harbour Coffee catalogue PDF') < t.indexOf('Weekly report'), 'a title match before a text match');
  assert.equal(t.at(-1), 'Harbour Coffee link check · Tue 1 Dec 12:02', 'routine runs last');
  assert.equal(s.search(open.ref, { now: NOW }).results[0].ref, open.ref, 'an exact ref first');
  assert.equal(s.search(open.ref.replace('-', ''), { now: NOW }).results[0].ref, open.ref, 'a ref typed without its dash');
  assert.equal(s.search(old.ref.toLowerCase(), { now: NOW }).results[0].ref, old.ref, 'any case');
});

test('typos and part-words find titles and text', async () => {
  const { db, add } = make();
  add('HC', 'Reach out about Greenwich 2027', { status: 'waiting', ago: 3 });
  add('SC', 'NeuronWriter rewrite of the homepage', { ago: 10 });
  add('SYS', 'Pay run', { brief: 'Priya sent her timesheet; the invoice is in Drive.', ago: 5 });
  const s = createSearch({ db, workerVocab: false });
  s.warm();
  await until(() => s.filled());
  assert.equal(titles(s.search('grenwich', { now: NOW }))[0], 'Reach out about Greenwich 2027');
  assert.equal(titles(s.search('greenw', { now: NOW }))[0], 'Reach out about Greenwich 2027');
  assert.equal(titles(s.search('nueronwriter', { now: NOW }))[0], 'NeuronWriter rewrite of the homepage');
  assert.equal(titles(s.search('neuron', { now: NOW }))[0], 'NeuronWriter rewrite of the homepage');
  // In text, a typo is put right from the index's own words.
  s.search('x', { now: NOW + 10 * 60_000 }); // word list read
  const r = s.search('timeshet', { now: NOW + 10 * 60_000 });
  assert.equal(titles(r)[0], 'Pay run');
  assert.ok(r.results[0].line.includes('\u0001timesheet\u0002'), r.results[0].line);
});

test('notes, questions, cards, messages, projects, processes and routines are searched, and kept current', () => {
  const { db, add } = make();
  const t = add('SC', 'Supplier onboarding', { ago: 4 });
  const s = createSearch({ db, workerVocab: false });
  s.warm();
  // Written after the index was made: the triggers put it in.
  db.prepare("INSERT INTO notes (task_id, source, text, created_at) VALUES (?, 'agent', 'Ultima portal login works now', ?)").run(t.id, NOW);
  let r = s.search('ultima portal', { now: NOW });
  assert.equal(r.results[0].ref, t.ref);
  assert.equal(r.results[0].where, 'Note');
  db.prepare("INSERT INTO sent_now (task_id, text, sent_at, how) VALUES (?, 'please chase the plinth quote', ?, 'now')").run(t.id, NOW);
  r = s.search('plinth', { now: NOW });
  assert.equal(r.results[0].where, 'Your message');
  // Asks (text ids) each get their own entry: a second ask must save.
  db.prepare("INSERT INTO asks (id, text, started, status) VALUES ('a-1', 'where is the gazebo invoice', 1, 'done')").run();
  db.prepare("INSERT INTO asks (id, text, started, status) VALUES ('b-2', 'gazebo delivery date', 1, 'done')").run();
  db.prepare("UPDATE asks SET answer = 'Thursday' WHERE id = 'b-2'").run();
  assert.equal(db.prepare('SELECT count(*) AS n FROM search_docs WHERE search_docs MATCH ?').get('gazebo').n, 2);
  // An edit replaces the old words.
  db.prepare("UPDATE notes SET text = 'Venture portal login works now' WHERE task_id = ?").run(t.id);
  assert.equal(s.search('ultima', { now: NOW }).results.length, 0);
  assert.equal(s.search('venture', { now: NOW }).results[0].ref, t.ref);
  // A deleted note goes too.
  db.prepare('DELETE FROM notes WHERE task_id = ?').run(t.id);
  assert.equal(s.search('venture', { now: NOW }).results.length, 0);
  // A process by name, and by what its steps do; a new step is searchable at once.
  const pid = db.prepare("INSERT INTO processes (slug, name, function, created_at, updated_at) VALUES ('bookkeeping', 'Bookkeeping', 'finance', 1, 1)").run().lastInsertRowid;
  db.prepare("INSERT INTO process_steps (process_id, key, pos, title) VALUES (?, 'recon', 1, 'Reconcile the Wise statements')").run(pid);
  r = s.search('reconcile wise', { now: NOW + 120_000 });
  assert.equal(r.results[0].kind, 'process');
  assert.equal(r.results[0].title, 'Bookkeeping');
  // Projects, routines and workspaces by name, workspaces by key too.
  db.prepare("INSERT INTO task_types (name, enabled) VALUES ('Daily tender check', 1)").run();
  const rt = s.search('tender check', { now: NOW + 60_000 });
  assert.equal(rt.results[0].kind, 'routine');
  const ws = s.search('sc', { now: NOW + 60_000 });
  assert.equal(ws.results[0].kind, 'workspace');
});

test('a two-letter word is found in text too, as a whole word, after the titles', () => {
  const { db, add } = make();
  add('SC', 'Course shortlist', { brief: 'Asking about qatar flights, then the QA and testing courses.', ago: 2 });
  add('SC', 'Flights', { brief: 'Qatar only', ago: 1 });
  add('SC', 'QA of the new shop', { ago: 60 });
  const s = createSearch({ db, workerVocab: false });
  s.warm();
  const r = s.search('QA', { now: NOW });
  assert.deepEqual(titles(r), ['QA of the new shop', 'Course shortlist']);
  assert.ok(r.results[1].line.includes('\u0001QA\u0002') && !r.results[1].line.includes('\u0001qatar\u0002'), r.results[1].line);
  assert.equal(s.search('a', { now: NOW }).results.filter((x) => x.title === 'Course shortlist').length, 0, 'one letter: titles only');
});

test('the empty box lists tasks opened lately and places to go; chats are never results', () => {
  const { db, add } = make();
  const a = add('SC', 'Opened first', { ago: 2 });
  const b = add('SC', 'Opened last', { ago: 9 });
  db.prepare('UPDATE tasks SET seen_at = ? WHERE id = ?').run(NOW - 1000, a.id);
  db.prepare('UPDATE tasks SET seen_at = ? WHERE id = ?').run(NOW, b.id);
  add('SC', 'Quick chat about stands', { status: 'chat', ago: 1 });
  const s = createSearch({ db, workerVocab: false });
  const e = s.search('', { now: NOW });
  assert.ok(e.empty);
  assert.deepEqual(titles(e).slice(0, 2), ['Opened last', 'Opened first']);
  assert.ok(e.pages.some((p) => p.url === '/routines'));
  assert.equal(s.search('quick chat', { now: NOW }).results.filter((r) => r.kind === 'task').length, 0);
});

test('a search of the live-sized data answers in well under a keystroke', async () => {
  const { db, add } = make();
  const words = 'harbour coffee link building outreach invoice audit sheet greenwich neuronwriter report shop pricing'.split(' ');
  for (let i = 0; i < 3000; i++) add(['SC', 'HC', 'SYS'][i % 3], `${words[i % 13]} ${words[(i * 7) % 13]} task ${i}`, { brief: `${words[(i * 3) % 13]} `.repeat(40), ago: i % 200, status: i % 5 ? 'done' : 'working' });
  const s = createSearch({ db, workerVocab: false });
  s.warm();
  await until(() => s.filled());
  s.search('warm', { now: NOW });
  // Each search timed in this thread's own CPU time (threadMs in helpers.js), not wall-clock time,
  // which on a busy host also counts the time the machine gave to other processes.
  const took = [];
  for (const q of ['harbour', 'hrabour coffee', 'link building', 'nueronwriter', 'sheet audit', 'w', 'st']) {
    const t0 = threadMs();
    s.search(q, { now: NOW });
    took.push(threadMs() - t0);
  }
  took.sort((x, y) => x - y);
  assert.ok(took.at(-1) < 150, `slowest search ${took.at(-1).toFixed(0)} ms`);
});

test('the first read of every title gives the thread back as it goes, and misses nothing changed meanwhile', async () => {
  const { db, add } = make();
  const made = [];
  db.transaction(() => {
    for (let i = 0; i < 3500; i++) made.push(add('SC', `Harbour task number ${i}`, { ago: 40 }));
  })();
  const s = createSearch({ db, workerVocab: false });
  let turns = 0;
  let on = true;
  const turn = () => {
    turns++;
    if (on) setImmediate(turn);
  };
  const warm = s.warm();
  turn();
  // Renamed after its slice was read, and one filed, while the rest are still to come.
  db.prepare('UPDATE tasks SET title = ?, updated_at = ? WHERE id = ?').run('Lighthouse repainting', NOW, made[0].id);
  const filed = add('SC', 'Breakwater survey', { ago: 0 });
  await warm;
  on = false;
  assert.ok(turns >= 3, `the thread was given back ${turns} times`);
  assert.equal(s.search('lighthouse repainting', { now: NOW }).results[0].ref, made[0].ref);
  assert.equal(s.search('breakwater survey', { now: NOW }).results[0].ref, filed.ref);
  assert.equal(s.search(made[3499].ref, { now: NOW }).results[0].ref, made[3499].ref);
  // A search that comes first reads them all at once, and the fill stops there.
  const s2 = createSearch({ db, workerVocab: false });
  const going = s2.warm();
  assert.equal(s2.search(made[3000].ref, { now: NOW }).results[0].ref, made[3000].ref);
  await going;
  db.close();
});

test('marks: titles and text show what matched; next words are one mark', () => {
  const hl = highlights('More links for Harbour Coffee', ['harbour', 'coffee']);
  assert.equal(markTitle('More links for Harbour Coffee', hl), 'More links for <mark>Harbour Coffee</mark>');
  assert.equal(markTitle('<b>Neuron</b>', highlights('<b>Neuron</b>', ['neur'])), '&lt;b&gt;<mark>Neur</mark>on&lt;/b&gt;');
  const sn = snippet(`${'filler '.repeat(60)}the Ultima portal works`, [{ prefix: 'ultima', exact: [] }]);
  assert.ok(sn.startsWith('…') && sn.endsWith('\u0001Ultima\u0002 portal works'), sn);
  const html = resultsHtml({ results: [{ kind: 'task', ref: 'SC-1', title: 'A <b>', hl: [], url: '/t/SC-1', status: 'done', label: 'Done', line: '\u0001x\u0002 <i>' }], more: true }, { q: 'x' });
  assert.match(html, /&lt;b&gt;/);
  assert.match(html, /<mark>x<\/mark> &lt;i&gt;/);
  assert.match(resultsHtml({ results: [{ kind: 'task', ref: 'SC-2', title: 't', hl: [], url: '/t/SC-2', status: 'done', line: '\u0001Harbour\u0002 \u0001Coffee\u0002 invoices' }] }, { q: 'x' }), /<mark>Harbour Coffee<\/mark> invoices/);
  assert.match(html, /Show all results/);
});

test('the index survives a restart and is made again when its version changes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-search-'));
  const file = path.join(dir, 'db.sqlite');
  let db = openDb(file);
  importSeed(db, seed);
  db.prepare("INSERT INTO tasks (ref, brand_id, title, status, created_at, updated_at) VALUES ('SC-9', 1, 'Plinth quote', 'done', 1, 1)").run();
  let s = createSearch({ db, workerVocab: false });
  s.warm();
  await until(() => s.filled());
  db.close();
  db = openDb(file);
  s = createSearch({ db, workerVocab: false });
  assert.equal(s.search('plinth', { now: NOW }).results[0].ref, 'SC-9');
  db.prepare("UPDATE meta SET value = 'old' WHERE key = 'search_docs_version'").run();
  s = createSearch({ db, workerVocab: false });
  s.warm();
  await until(() => s.filled());
  assert.equal(db.prepare('SELECT count(*) AS n FROM search_docs WHERE search_docs MATCH ?').get('plinth').n, 1);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a column added to a table for something else leaves the index alone', async () => {
  const { db, add } = make();
  add('SC', 'Plinth quote');
  let s = createSearch({ db, workerVocab: false });
  s.warm();
  await until(() => s.filled());
  db.exec('ALTER TABLE tasks ADD COLUMN unrelated TEXT');
  db.prepare("INSERT INTO search_docs (rowid, title, body, kind) VALUES (99999, 'sentinel', '', 1)").run();
  s = createSearch({ db, workerVocab: false });
  s.ensure();
  assert.ok(db.prepare('SELECT 1 FROM search_docs WHERE rowid = 99999').get(), 'not rebuilt');
  assert.equal(s.search('plinth', { now: NOW }).results[0].title, 'Plinth quote');
});
