// A task's ref is its workspace's key and a number, and a key is not always letters alone: a second
// workspace whose letters are taken gets a number (ABC2), and a name with a digit keeps it (3E). Every
// place that finds a ref in text, a folder or an address knows both (src/refs.js), and a word with a
// number in it (SHA-256, A4-2, a date) is still only a word.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { findFiledRef } from '../src/ask.js';
import { ensureTag, getTask, openDb } from '../src/db.js';
import { normaliseMessage } from '../src/errors.js';
import { otherFolderTask, ownFolder } from '../src/files.js';
import { pagePattern } from '../src/help.js';
import { errorHref, slugify } from '../src/links.js';
import { refsToTitles } from '../src/names.js';
import { noteKeys } from '../src/refs.js';
import * as processes from '../src/processes.js';
import { createRunSync } from '../src/runs.js';
import * as runtasks from '../src/runtasks.js';
import { scrub } from '../src/scrub.js';
import { createSearch } from '../src/search.js';
import { refsIn } from '../src/timeline.js';
import { attributeSession } from '../src/tokens.js';
import { richText, shortLabel } from '../src/views.js';
import { lookUp } from '../src/voice.js';
import { quiet, setup } from './helpers.js';

const root = path.resolve(import.meta.dirname, '..');

// Three made-up workspaces: ABC, ABC2 (its letters were taken) and 3E, with a few tasks in each.
async function fixture(t) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const { db, tasks } = ctx;
  for (const name of ['Acme Bread Cafe', 'Acorn Bike Club', '365 Events']) ensureTag(db, name, 'brand');
  assert.deepEqual(db.prepare('SELECT key FROM brands ORDER BY id DESC LIMIT 3').all().map((b) => b.key), ['3E', 'ABC2', 'ABC']);
  const add = async (brand, title) => (await tasks.create({ brand, title, brief: 'b', start: false })).ref;
  const refs = [];
  for (const [brand, title] of [['Acme Bread Cafe', 'Order the flour'], ['Acme Bread Cafe', 'Paint the shop front'], ['Acorn Bike Club', 'Mend the trailer'], ['Acorn Bike Club', 'Book the hall'], ['365 Events', 'Print the badges']]) refs.push(await add(brand, title));
  assert.deepEqual(refs, ['ABC-1', 'ABC-2', 'ABC2-1', 'ABC2-2', '3E-1']);
  return { ...ctx, id: (ref) => getTask(db, ref).id, title: (ref) => getTask(db, ref)?.title };
}

test('a ref in text reads as its task, and never one left bare', async (t) => {
  const { title } = await fixture(t);
  assert.equal(refsToTitles('After ABC2-1, 3E-1 and ABC-1.', title), 'After “Mend the trailer”, “Print the badges” and “Order the flour”.');
  assert.equal(refsToTitles('ABC2-1/3 is running', title), '“Mend the trailer” is running');
  assert.equal(refsToTitles('see /t/ABC2-1 and ?ref=3E-1', title), 'see /t/ABC2-1 and ?ref=3E-1', 'an address still works');
});

test('words linked to a task are that link', async (t) => {
  await fixture(t);
  assert.match(richText('See [the trailer](ABC2-1) and [badges](3E-1).'), /<a href="\/t\/ABC2-1">the trailer<\/a> and <a href="\/t\/3E-1">badges<\/a>/);
});

test('a ref is left out of addresses and short names', async (t) => {
  await fixture(t);
  assert.equal(slugify('Fix ABC2-12 stock (3E-4)'), 'fix-stock');
  assert.equal(shortLabel('Send the invoices (7 Jan, ABC2-12, Sam)'), 'Send the invoices (7 Jan, Sam)');
  assert.equal(shortLabel('3E-4: check replies'), 'Check replies');
  assert.equal(runtasks.plainName('Stock check (ABC2-12)'), 'Stock check');
  assert.equal(processes.plainReason('ABC2-12: paused until the move'), 'paused until the move');
  assert.equal(pagePattern('https://x.example/t/ABC2-12/files'), '/t/<task>/files');
  assert.equal(pagePattern('https://x.example/t/3E-4'), '/t/<task>');
  assert.equal(scrub('ABC2-12 and 3E-4/1 both failed'), '[task] and [task] both failed');
});

test('a refusal naming any ref is one entry in the error log, and an old address of it still opens it', async (t) => {
  await fixture(t);
  const plain = normaliseMessage('task_get: No task ABC-12.');
  // XY7 is no workspace here: the refusal is about refs nobody has.
  for (const ref of ['ABC2-48', 'abc2-48', '3E-4', 'XY7-1', 'ABC12-3']) assert.equal(normaliseMessage(`task_get: No task ${ref}.`), plain, ref);
  assert.equal(normaliseMessage('pages 10-12 of 2026-12-03'), 'pages #-# of #-#-#', 'a range or a date is no ref');
  assert.equal(errorHref({ id: 1, link_code: 'abc234', message: 'No task ABC2-48.' }), '/errors/abc234/no-task');
});

test("a folder named after a task is that task's, never the one its first letters and number spell", async (t) => {
  const { db, id } = await fixture(t);
  const tmp = (d) => `/home/max/.agent/tmp/${d}/shot.png`;
  for (const [dir, ref] of [['abc2-1', 'ABC2-1'], ['ABC2-1-round2', 'ABC2-1'], ['abc2_1', 'ABC2-1'], ['3e-1', '3E-1'], ['3e1', '3E-1'], ['x-3e-1', '3E-1'], ['abc-2', 'ABC-2'], ['abc2', 'ABC-2'], ['abc-2-1', 'ABC-2']]) {
    assert.deepEqual(refsIn(tmp(dir)), [ref], dir);
    assert.equal(ownFolder(tmp(dir), ref), true, dir);
    assert.equal(otherFolderTask(db, tmp(dir), ref), null, `${dir} is ${ref}'s own`);
    assert.equal(otherFolderTask(db, tmp(dir), 'ABC-1'), id(ref), dir);
  }
  assert.equal(ownFolder(tmp('abc2-1'), 'ABC-2'), false);
  assert.equal(ownFolder(tmp('abc2-12'), 'ABC2-1'), false);
  assert.equal(ownFolder(tmp('13e1'), '3E-1'), false);
  assert.equal(otherFolderTask(db, tmp('abc2-99'), 'ABC-1'), null, 'a task there is not: nobody else is given its files');
  // No workspace SC2: the second round of SC-2.
  assert.deepEqual(refsIn(tmp('sc2-2')), ['SC-2']);
  assert.equal(ownFolder(tmp('sc2-2'), 'SC-2'), true);
  assert.deepEqual(refsIn(`${tmp('2026-12-27')} ${tmp('20261227-sc-4')} ${tmp('tmpab12cd')}`), []);
});

test('a task is found by any ref: on a call, in an Ask, from a run and in the search box', async (t) => {
  const { db, id } = await fixture(t);
  assert.deepEqual(lookUp(db, 'open ABC2-1 please').map((x) => x.ref), ['ABC2-1']);
  assert.equal(findFiledRef(db, 'Filed under UTF-8 as ABC2-2.', Date.now() - 60_000), 'ABC2-2');
  assert.equal(findFiledRef(db, 'Filed as 3E-1.', Date.now() - 60_000), '3E-1');
  const add = db.prepare("INSERT INTO token_sessions (id, source, title, started_at) VALUES (?, 'oneshot', ?, ?)");
  add.run('one', 'Execute ABC2-1 lane', 1);
  add.run('two', 'SHA-256 check for 3E-1', 1);
  assert.equal(attributeSession(db, 'one').task_id, id('ABC2-1'));
  assert.equal(attributeSession(db, 'two').task_id, id('3E-1'));
  const s = createSearch({ db, workerVocab: false });
  for (const q of ['ABC2-1', 'abc2 1', 'abc21']) assert.equal(s.search(q).results[0]?.ref, 'ABC2-1', q);
  for (const q of ['3E-1', '3e1']) assert.equal(s.search(q).results[0]?.ref, '3E-1', q);
  assert.equal(s.search('abc2').results.some((r) => r.ref === 'ABC-2'), true);
});

test("a run is its folder's task: what the folder is called is read here, where the workspaces are known", async (t) => {
  const { db, id } = await fixture(t);
  const now = Date.now() / 1000;
  const sess = (sid, o) => ({ id: sid, agent: 'main', source: 'oneshot', title: '', parent: null, root: sid, job: null, started: now - 3 * 86400, ended: null, active: now - 3 * 86400, msgs: 2, usage: [], ...o });
  const asked = [];
  let sessions = [sess('old', { ref: 'ABC-2' })];
  const sync = createRunSync({ db, log: quiet, read: async (cmd, since) => {
    if (cmd !== 'runs') return cmd === 'jobs' ? { now, agents: {} } : {};
    asked.push(since);
    return { now, agents: { main: { ok: true } }, sessions };
  } });
  const owner = (sid) => db.prepare('SELECT owner_id FROM runs WHERE session_id = ?').get(sid).owner_id;
  await sync.syncAll();
  assert.equal(owner('old'), id('ABC-2'), "a bridge that reads the ref itself can't know");
  sessions = [sess('new', { ref: 'ABC-2', dir: 'abc2-1', active: now }), sess('round', { ref: 'SC-5', dir: 'sc5-2', active: now })];
  await sync.syncAll();
  assert.equal(owner('new'), id('ABC2-1'));
  assert.equal(db.prepare("SELECT ref_hint FROM runs WHERE session_id = 'round'").get().ref_hint, 'SC-5');
  // Read again, once, from the first run filed the old way.
  sessions = [sess('old', { ref: 'ABC-2', dir: 'abc2-1' })];
  await sync.syncAll();
  assert.ok(asked[2] < now - 2 * 86400, 'back to the misread one');
  assert.equal(owner('old'), id('ABC2-1'));
  await sync.syncAll();
  assert.ok(asked[3] > now - 3600, 'and only once');
});

test('files kept under the wrong task, or none, go to the task whose folder they are in', async (t) => {
  const dir = fs.mkdtempSync(path.join((await import('node:os')).tmpdir(), 'ttu-refshape'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'x.db');
  let db = openDb(file);
  for (const name of ['Acme Bread Cafe', 'Acorn Bike Club']) ensureTag(db, name, 'brand');
  const brand = (k) => db.prepare('SELECT id FROM brands WHERE key = ?').get(k).id;
  const task = (ref, k) => db.prepare("INSERT INTO tasks (ref, brand_id, title, status, created_at, updated_at) VALUES (?, ?, 'x', 'done', 1, 1)").run(ref, brand(k)).lastInsertRowid;
  const [a, b] = [task('ABC-2', 'ABC'), task('ABC2-1', 'ABC2')];
  const other = task('ABC-9', 'ABC');
  const put = db.prepare("INSERT INTO files (id, source, path, name, mime, kind, status, task_id, created_at) VALUES (?, 'remote', ?, 'n', 'image/png', 'image', 'ok', ?, 1)");
  put.run('nobody', '/h/tmp/abc2-1/a.png', null);
  put.run('wrong', '/h/tmp/abc2-1/b.png', a);
  put.run('kept', '/h/tmp/abc2-1/c.png', other);
  put.run('right', '/h/tmp/abc2/d.png', a);
  put.run('loose', '/h/tmp/sc4/e.png', null);
  db.prepare("DELETE FROM meta WHERE key = 'files_by_folder'").run();
  db.close();
  db = openDb(file);
  const at = Object.fromEntries(db.prepare('SELECT id, task_id FROM files').all().map((f) => [f.id, f.task_id]));
  db.close();
  assert.deepEqual(at, { nobody: b, wrong: b, kept: other, right: a, loose: null });
});

// A seed file (https://techteamup.com/docs/install/#seed) can give a workspace any key.
test("a workspace's own long key, from the install's seed file, is found like the rest", async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const { db, tasks } = ctx;
  db.prepare("INSERT INTO brands (key, name, sort) VALUES ('BAKERY', 'The Bakery', 99)").run();
  noteKeys(['BAKERY']);
  ensureTag(db, 'The Bakery', 'brand');
  const ref = (await tasks.create({ brand: 'The Bakery', title: 'Prove the dough', brief: 'b', start: false })).ref;
  assert.equal(ref, 'BAKERY-1');
  assert.equal(findFiledRef(db, 'Filed as BAKERY-1.', Date.now() - 60_000), ref);
  assert.deepEqual(lookUp(db, 'open BAKERY-1 please').map((x) => x.ref), [ref]);
  assert.equal(refsToTitles('After BAKERY-1', (r) => getTask(db, r)?.title), 'After “Prove the dough”');
});

test('a word with a number in it is only a word', async (t) => {
  const { title } = await fixture(t);
  const words = 'A4-2, B12-7, MP3-1, H2-4, 2026-12-03, 1.3E-12, COVID-19';
  assert.equal(refsToTitles(`${words}, SHA-256, UTF-8`, title), `${words}, SHA-256, UTF-8`);
  assert.equal(slugify('Print A4-2 and MP3-1 by 2026-12-03'), 'print-a4-2-and-mp3-1-by-2026-12-03');
  assert.equal(shortLabel('Print A4-2 by 2026-12-03'), 'Print A4-2 by 2026-12-03');
  assert.equal(scrub('Print A4-2, MP3-1'), 'Print A4-2, MP3-1');
  assert.ok(!richText('[the sheet](A4-2)').includes('<a '));
});

// The pattern is written once. A letters-only copy of it is how every one of the places above came to
// miss ABC2-1, and each looked right on its own.
test('no ref pattern is written outside src/refs.js', () => {
  // Letters only, then a number after a dash, an optional one or none: [A-Z]{2,5}-\d+, ([a-z]{2,4})(\d+).
  // A model's name is spelled out (claude-([a-z]+)-(\d+)), so it is not one.
  const LETTERS_THEN_NUMBER = /(?<!claude-\()\[(?:A-Z|a-z|A-Za-z|a-zA-Z)\](?:\{\d+(?:,\d*)?\}|[+*])\)?(?:\[[-_ ]+\]|\\?-)?\??\(?(?:\\\\?d|\[0-9\])/;
  for (const s of ['/\\b[A-Z]{2,5}-\\d+\\b/', '([a-z]{2,4})(\\d{1,5})', '([A-Za-z]+)-(\\d+)', '[a-z]{2,6}[- ]?\\d+', '`[A-Z]{2,4}-\\\\d+`']) assert.match(s, LETTERS_THEN_NUMBER, 'the check sees one');
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const p = `${dir}/${e.name}`;
      if (e.isDirectory()) {
        if (!/node_modules|\.venv|vendor|tests|models/.test(e.name)) walk(p);
      } else if (/\.(m?js|py)$/.test(e.name) && p !== 'src/refs.js') files.push(p);
    }
  };
  for (const d of ['src', 'public', 'scripts', 'relay', 'voice']) walk(d);
  assert.ok(files.length > 100);
  const found = files.flatMap((f) => fs.readFileSync(path.join(root, f), 'utf8').split('\n').map((line, i) => (LETTERS_THEN_NUMBER.test(line) ? `${f}:${i + 1} ${line.trim().slice(0, 120)}` : null)).filter(Boolean));
  assert.deepEqual(found, [], "use refPattern, maybeRefs, folderRefs or typedRefs from src/refs.js: a key can hold a number (ABC2-1, 3E-4)");
});
