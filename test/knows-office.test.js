import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { csvRows, readOffice, readParts, records, tableWords } from '../src/office.js';
import * as K from '../src/knows.js';
import { startKnows } from '../src/knowsrun.js';
import { insertPerson } from '../src/people.js';
import * as T from '../src/teams.js';
import { quiet, setup } from './helpers.js';

// A zip of parts, stored as they are.
function zip(parts, flags = 0) {
  const all = [];
  const dir = [];
  let at = 0;
  for (const [name, s] of Object.entries(parts)) {
    const [n, b] = [Buffer.from(name), Buffer.from(s)];
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50); h.writeUInt32LE(b.length, 18); h.writeUInt32LE(b.length, 22); h.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50); c.writeUInt16LE(flags, 8); c.writeUInt32LE(b.length, 20); c.writeUInt32LE(b.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(at, 42);
    all.push(h, n, b); dir.push(c, n); at += 30 + n.length + b.length;
  }
  const d = Buffer.concat(dir);
  const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50); e.writeUInt16LE(Object.keys(parts).length, 8); e.writeUInt16LE(Object.keys(parts).length, 10); e.writeUInt32LE(d.length, 12); e.writeUInt32LE(at, 16);
  return Buffer.concat([...all, d, e]);
}
const cell = (r, v) => (typeof v === 'number' ? `<x:c r="${r}"><x:v>${v}</x:v></x:c>` : `<x:c r="${r}" t="inlineStr"><x:is><x:t>${v}</x:t></x:is></x:c>`);
const sheet = (rows) => `<x:worksheet><x:sheetData>${rows.map((r, i) => `<x:row>${r.map((v, j) => cell('ABCDEF'[j] + (i + 1), v)).join('')}</x:row>`).join('')}</x:sheetData></x:worksheet>`;
const book = (sheets, more = {}) => zip({
  'xl/workbook.xml': `<x:workbook><x:sheets>${sheets.map((s, i) => `<x:sheet name="${s.name}"${s.hidden ? ' state="veryHidden"' : ''} r:id="r${i}"/>`).join('')}</x:sheets></x:workbook>`,
  'xl/_rels/workbook.xml.rels': `<Relationships>${sheets.map((_, i) => `<Relationship Id="r${i}" Target="worksheets/s${i}.xml"/>`).join('')}</Relationships>`,
  ...Object.fromEntries(sheets.map((s, i) => [`xl/worksheets/s${i}.xml`, sheet(s.rows)])), ...more });
const STOCK = { name: 'Stock', rows: [['Item', 'Level', 'Cost price'], ['Pan &amp; lid', 4, 3.1], ['Pot', 9, 7.2]] };

test('a workbook is read whole: hidden sheets, comments, a pivot’s own copy; what can’t be read refuses the file', () => {
  const d = readParts(book([STOCK, { name: 'Old', hidden: true, rows: [['Name', 'Salary'], ['Kit', 24600]] }], { 'xl/comments1.xml': '<comments><comment><t>Farah is going</t></comment></comments>', 'xl/pivotCache/pivotCacheRecords1.xml': '<r><s v="Bonus 900"/></r>', 'xl/theme/theme1.xml': '<a>Office</a>' }));
  assert.deepEqual(d.sheets[0].rows[1], ['Pan & lid', '4', '3.1']);
  assert.equal(d.sheets[1].hidden, true);
  assert.match(d.words, /Farah is going/);
  assert.match(d.words, /Bonus 900/);
  assert.doesNotMatch(d.words, /Office/);
  assert.deepEqual(records(d.sheets[0].rows)[1], { Item: 'Pot', Level: '9', 'Cost price': '7.2' });
  assert.throws(() => readParts(book([STOCK], { 'xl/vbaProject.bin': 'x' })), /can't be read/);
  assert.throws(() => readParts(zip({ 'a.xml': 'x' }, 1)), /password/);
  assert.throws(() => readParts(Buffer.alloc(4000)), /not a zip/);
});
test('a document keeps deleted words and pictures; a long table still shows a remark near its end', () => {
  const d = readParts(zip({ 'word/document.xml': '<w:document><w:p><w:t>Days start at 7</w:t></w:p><w:p><w:del><w:delText>Farah goes</w:delText></w:del></w:p></w:document>', 'word/media/a.png': 'PIC' }));
  assert.equal(d.words, 'Days start at 7\nFarah goes');
  assert.equal(Buffer.from(d.images[0], 'base64').toString(), 'PIC');
  const rows = [['Item', 'Notes'], ...Array.from({ length: 900 }, (_, i) => [`${i}`, i === 880 ? 'final warning for Jude' : 'Checked'])];
  const said = tableWords({ name: 'Count', rows });
  assert.match(said, /final warning for Jude/);
  assert.ok(said.length < 2000);
  assert.deepEqual(csvRows('a;b\n"1;2";"say ""x"""\n'), [['a', 'b'], ['1;2', 'say "x"']]);
});
test('a spreadsheet opens to whoever may have all of it; others get the columns they may have; a long file is read to its end', async (t) => {
  const { db } = setup();
  const add = (name, role = 'member') => { const p = insertPerson(db, { email: `${name}@x.test`, name, role, passHash: 'x' }); return p.id ?? p; };
  const [alex, sam, bea] = [add('Alex', 'admin'), add('Sam'), add('Bea')];
  const team = Number(db.prepare("INSERT INTO brands (key, name, next_num) VALUES ('WORK', 'Work', 1)").run().lastInsertRowid);
  T.startTeams(db, 'one', () => team, alex);
  T.setStanding(db, alex, 'owner', alex);
  T.setPeople(db, team, [sam, bea], alex);
  const id = Number(db.prepare("INSERT INTO tasks (ref, brand_id, title, brief, status, session_id, owner_id, created_at, updated_at) VALUES ('W-1', ?, 'x', 'x', 'working', 's', ?, 1, 1)").run(team, bea).lastInsertRowid);
  db.prepare('INSERT INTO task_watchers (task_id, user_id, created_at) VALUES (?, ?, 1)').run(id, sam);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (fid, name, b) => { fs.writeFileSync(path.join(dir, fid), b); db.prepare("INSERT INTO files (id, source, path, name, mime, kind, size, status, uploaded_by, created_at) VALUES (?, 'upload', ?, ?, 'x', 'doc', ?, 'ok', ?, 1)").run(fid, path.join(dir, fid), name, b.length, bea); };
  const files = { row: (x) => db.prepare('SELECT * FROM files WHERE id = ?').get(x), local: async (f) => f.path, attachments: async (ids) => ({ text: '', images: [], said: '', ids }) };
  const complete = async (sys, user) => {
    if (/asthma/.test(user)) return JSON.stringify({ holds: [{ kind: 'Health', details: [], health: true }], facts: [] });
    if (/list what a company file holds/.test(sys)) return JSON.stringify({ holds: [{ kind: 'Stock', details: ['item', 'level', ...(/Cost price|3\.1/.test(user) ? ['cost'] : [])] }, ...(/BONUS/.test(user) ? [{ kind: 'Pay', details: ['bonus'] }] : [])], facts: [] });
    if (/laid out/.test(sys)) return JSON.stringify({ records: [{ at: 'Stock[]', kind: 'Stock', about: '', fields: { Item: 'item', Level: 'level', 'Cost price': 'cost' } }], plain: [] });
    return JSON.stringify({ facts: [], asks: [], clean: 'Here is the sheet' });
  };
  const sent = [];
  const removed = [];
  let line = null;
  const tasks = { knowsBy: (fn) => { line = fn; }, message: async (_r, _x, o) => { sent.push(o); return {}; }, create: async () => ({}) };
  const k = startKnows({ db, tasks, files, complete, log: quiet });
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('knows_on', '1')").run();
  K.addKind(db, { name: 'Stock', details: ['item', 'level', 'cost'] });
  const give = (u, rows) => { K.suggest(db, u, rows); K.confirm(db, alex, u, K.stamp(K.rowsOf(db, u, 'suggested'))); };
  give(bea, [{ kind: 'Stock', level: 'all' }]);
  give(sam, [{ kind: 'Stock', level: 'some', leaves: ['cost'] }]);
  put('f1', 'stock.xlsx', book([STOCK]));
  await tasks.message('W-1', 'Here is the sheet', { user: { id: bea }, files: { ids: ['f1'], said: '' } });
  assert.equal(K.mayFile(db, bea, 'f1'), true);
  assert.equal(K.mayFile(db, sam, 'f1'), false);
  assert.equal(sent[0].files, null);
  const said = await line({ id, title: 'x' }, 'Here is the sheet');
  assert.match(said, /"Item":"Pan & lid","Level":"4"/);
  assert.doesNotMatch(said, /3\.1|7\.2/);
  put('f2', 'long.txt', `${'words '.repeat(9000)} BONUS`);
  await k.readFile('f2', { by: alex });
  assert.equal(K.mayFile(db, sam, 'f2'), false);
  assert.match(db.prepare("SELECT kinds FROM info_files WHERE file_id = 'f2'").get().kinds, /Pay/);
  put('f4', 'rota.xlsx', book([{ name: 'Rota', rows: [['Name', 'Note'], ['Jude', 'asthma']] }]));
  await tasks.message('W-1', 'Here is the sheet', { user: { id: bea }, files: { ids: ['f4'], said: '' } });
  assert.equal(sent.at(-1).files, null);
  assert.equal(K.sickFile(db, 'f4'), true);
  assert.equal(K.mayFile(db, sam, 'f4'), false);
  assert.doesNotMatch(await line({ id, title: 'x' }, 'Here is the sheet'), /asthma/);
  assert.match(K.toldTo(db, bea).at(-1).text, /The agent hasn’t been given the file/);
  assert.deepEqual(K.sickFiles(db, bea).map((f) => f.id), ['f4']);
  assert.deepEqual(K.sickFiles(db, sam), []);
  await assert.rejects(k.removeFile({ id: 'f1', by: sam }), /isn’t here/);
  k.sorts.health(alex, true);
  assert.equal(K.sickFile(db, 'f4'), false);
  assert.equal(K.mayFile(db, sam, 'f4'), false); // until an owner says who gets it
  k.sorts.health(alex, false);
  files.remove = (x) => { removed.push(x); db.prepare('DELETE FROM files WHERE id = ?').run(x); };
  // The chat that may have read it starts again, and its step list goes with it: a step can name what was removed.
  db.prepare("UPDATE files SET task_id = ? WHERE id = 'f4'").run(id);
  db.prepare("INSERT INTO step_labels (session_id, first_call_id, last_call_id, label, created_at) VALUES ('s', 'a', 'b', 'Read that Jude has asthma', 1), ('other', 'a', 'b', 'Kept', 1)").run();
  tasks.freshChat = async () => 's';
  await k.removeFile({ id: 'f4', by: bea });
  assert.deepEqual(removed, ['f4']);
  assert.deepEqual(db.prepare('SELECT label FROM step_labels').all().map((r) => r.label), ['Kept']);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM info_files WHERE file_id = 'f4'").get().n, 0);
  put('f3', 'old.xlsx', Buffer.alloc(300));
  await k.readFile('f3', { by: bea });
  assert.equal(K.mayFile(db, sam, 'f3'), false);
  assert.match(K.toldTo(db, bea).at(-1).text, /couldn’t be read/);
  await assert.rejects(readOffice(path.join(dir, 'f3'), 'old.xlsx'));
});

test('an account number far down a long sheet is read, though figures like the rest aren’t repeated', () => {
  const rows = [['Item', 'Notes'], ...Array.from({ length: 400 }, (_, i) => [`Pan ${i % 3}`, `${i}.50`])]; rows[300][1] = '10442917';
  const said = tableWords({ name: 'S', rows }); assert.match(said, /10442917/); assert.ok(said.length < 3000, String(said.length));
});
