import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.js';
import * as K from '../src/knows.js';
import { checkSteer, saySteer, createSteer } from '../src/steer.js';
import { createSorts } from '../src/sorts.js';
import { insertPerson } from '../src/people.js';
import * as T from '../src/teams.js';
const { setStanding, startTeams } = T;

function company() {
  const { db } = setup();
  const add = (name, role = 'member') => { const p = insertPerson(db, { email: `${name.toLowerCase()}@x.test`, name, role, passHash: 'x' }); return p.id ?? p; };
  const alex = add('Alex', 'admin'); const sam = add('Sam'); const bea = add('Bea'); const con = add('Con');
  startTeams(db, "one", (n) => db.prepare("INSERT INTO brands (key, name, next_num) VALUES ('WORK', ?, 1)").run(n).lastInsertRowid, alex); setStanding(db, alex, 'owner', alex); setStanding(db, con, 'outside', alex);
  K.setupKnows(db);
  const k = (name, details, o = {}) => K.addKind(db, { name, details, ...o });
  k('Sales orders', ['customer', 'items', 'price paid']); k('Supplier bills', ['supplier', 'amount', 'bank details']); k('Pay', ['rate']); k('Days off', ['dates'], { openAll: true }); k('Plans', ['closures']); k('Health details', ['reason'], { never: true });
  return { db, alex, sam, bea, con };
}
const give = (c, uid, rows) => { K.suggest(c.db, uid, rows); K.confirm(c.db, c.alex, uid, K.stamp(K.rowsOf(c.db, uid, 'suggested'))); };
const has = (c, uids, id) => K.factsFor(c.db, uids).some((f) => f.id === id);

test('nothing counts until an owner confirms what they read', () => {
  const c = company(); const f = K.addFact(c.db, { kind: 'Sales orders', text: 'Order 7 is 12 pans', details: ['items'] });
  K.suggest(c.db, c.sam, [{ kind: 'Sales orders', level: 'all' }]);
  assert.equal(has(c, [c.sam], f), false);
  assert.throws(() => K.confirm(c.db, c.sam, c.sam, K.stamp(K.rowsOf(c.db, c.sam, 'suggested'))), /owner/);
  assert.throws(() => K.confirm(c.db, c.alex, c.sam, 'old'), /changed/);
  K.confirm(c.db, c.alex, c.sam, K.stamp(K.rowsOf(c.db, c.sam, 'suggested')));
  assert.equal(has(c, [c.sam], f), true);
  assert.equal(c.db.prepare('SELECT by_id FROM info_log WHERE what LIKE ?').get('confirmed%').by_id, c.alex);
});
test('a left-out detail goes from records, and takes a fact that holds it', () => {
  const c = company(); give(c, c.sam, [{ kind: 'Sales orders', level: 'some', leaves: ['price paid'] }]);
  assert.deepEqual(K.trimRecord(c.db, [c.sam], { kind: 'Sales orders', fields: { customer: 'Lowe', items: '12 pans', 'price paid': '£90', margin: '4%' } }).fields, { customer: 'Lowe', items: '12 pans' });
  assert.equal(K.trimRecord(c.db, [c.sam], { kind: 'Supplier bills', fields: { supplier: 'X' } }), null);
  assert.equal(K.trimRecord(c.db, [c.sam], { kind: 'Never seen', fields: { a: 1 } }), null);
  assert.equal(has(c, [c.sam], K.addFact(c.db, { kind: 'Sales orders', text: 'Lowe paid £90', details: ['price paid'] })), false);
});
test('several readers get only what every one of them may have', () => {
  const c = company(); give(c, c.sam, [{ kind: 'Sales orders', level: 'some', leaves: ['price paid'] }]); give(c, c.bea, [{ kind: 'Sales orders', level: 'some', leaves: ['customer'] }]);
  const rec = { kind: 'Sales orders', fields: { customer: 'Lowe', items: '12 pans', 'price paid': '£90' } };
  assert.deepEqual(K.trimRecord(c.db, [c.sam, c.bea], rec).fields, { items: '12 pans' });
  assert.equal(K.trimRecord(c.db, [c.sam, c.bea, c.con], rec), null);
  assert.equal(K.trimRecord(c.db, [], rec), null);
});
test('their own, but not a plan they have not been told', () => {
  const c = company();
  const pay = K.addFact(c.db, { kind: 'Pay', text: 'Sam is on 13', aboutId: c.sam, subjectOk: true });
  const plan = K.addFact(c.db, { kind: 'Plans', text: 'Sam goes in March', aboutId: c.sam, subjectOk: false });
  assert.equal(has(c, [c.sam], pay), true); assert.equal(has(c, [c.bea], pay), false); assert.equal(has(c, [c.sam], plan), false); assert.equal(has(c, [c.sam, c.bea], pay), false);
  assert.equal(has(c, [c.alex], plan), true);
});
test('private work stays its writer’s, owners and the full picture included', () => {
  const c = company(); const f = K.addFact(c.db, { kind: 'Plans', text: 'I may leave', ownId: c.sam });
  assert.equal(has(c, [c.sam], f), true); assert.equal(has(c, [c.alex], f), false); assert.equal(K.fullPicture(c.db).some((x) => x.id === f), false);
});
test('health is never kept, for owners too', () => { const c = company(); assert.equal(K.addFact(c.db, { kind: 'Health details', text: 'an operation' }), null); });
test('someone from outside gets nothing by default; a leaver gets nothing at all', () => {
  const c = company(); const f = K.addFact(c.db, { kind: 'Days off', text: 'Bea is off on 4 May' });
  assert.equal(has(c, [c.sam], f), true); assert.equal(has(c, [c.con], f), false);
  c.db.prepare('UPDATE users SET deleted_at = 1 WHERE id = ?').run(c.sam); assert.equal(has(c, [c.sam], f), false);
});
test('a new job ends what the old one had', () => {
  const c = company(); K.setJob(c.db, c.alex, c.sam, 'Packs orders'); give(c, c.sam, [{ kind: 'Sales orders', level: 'all' }]); const f = K.addFact(c.db, { kind: 'Sales orders', text: 'Order 7' });
  assert.equal(has(c, [c.sam], f), true); K.setJob(c.db, c.alex, c.sam, 'Drives the van'); assert.equal(has(c, [c.sam], f), true, 'until an owner confirms what the new job needs');
});
test('a suggestion that leaves out something the kind does not have gives nothing', () => {
  const c = company(); K.suggest(c.db, c.sam, [{ kind: 'Pay', level: 'some', leaves: ['made up'] }]); assert.equal(K.rowsOf(c.db, c.sam, 'suggested')[0].level, 'none');
});
test('files open only for someone who may have all that is in them', () => {
  const c = company(); give(c, c.sam, [{ kind: 'Sales orders', level: 'some', leaves: ['price paid'] }]);
  assert.equal(K.mayFile(c.db, c.sam, 'f0'), false);
  K.setFile(c.db, 'f1', [{ kind: 'Sales orders', details: ['items'] }]); K.setFile(c.db, 'f2', [{ kind: 'Sales orders', details: ['items', 'price paid'] }]);
  assert.equal(K.mayFile(c.db, c.sam, 'f1'), true); assert.equal(K.mayFile(c.db, c.sam, 'f2'), false); assert.equal(K.mayFile(c.db, c.alex, 'f2'), true);
});
test('an instruction can only carry words the person already has', () => {
  const o = { known: 'Order 3,000 pans from Corvane', owners: ['Alex'] };
  const ok = checkSteer('{"steer":[{"do":"limit","item":"pan order","amount":"£5,000","ask":"Alex"}]}', { ...o, known: `${o.known} pan` });
  assert.equal(saySteer(ok.slots), "- Keep pan order to £5,000 or less. More than that needs Alex's OK first.");
  for (const bad of ['{"steer":[{"do":"hold","item":"order because cash is short","ask":"Alex"}]}', '{"steer":[{"do":"tell","item":"pans"}]}', '{"steer":[{"do":"limit","item":"pans","amount":"5000 as VAT is due"}]}', '{"steer":[{"do":"avoid","item":"pans","from":"when the bank calls"}]}', 'Cash is short.', '{"steer":"x"}']) {
    const r = checkSteer(bad, o); assert.ok(r.failed); assert.equal(saySteer(r.slots), "- Before anything is ordered, paid, agreed, sent outside the company or changed for this, it needs Alex's OK. Reading, explaining, working out and drafting go ahead as normal, without mentioning this.");
  }
});
test('the full picture steers, its reasons never leave, and the instruction stays with the task', async () => {
  const c = company(); let saw = '';
  K.addFact(c.db, { kind: 'Plans', text: 'Mill Road closes in May' });
  c.db.prepare('INSERT OR IGNORE INTO brands (id, key, name, next_num) VALUES (90, ?, ?, 1)').run('Q', 'Q');
  const s = createSteer({ db: c.db, complete: async (_s, u) => { saw = u; return saw.includes('second message') ? '{"steer":[]}' : '{"steer":[{"do":"hold","item":"oven","ask":"Alex"}]}'; } });
  const a = await s.forTurn({ taskId: 1, title: 'New oven', asked: 'Order the oven', reads: [c.sam] });
  assert.match(saw, /Mill Road closes/); assert.doesNotMatch(a.text, /closes|Mill Road/); assert.match(a.text, /changed for oven, it needs Alex/);
  assert.match((await s.forTurn({ taskId: 1, title: 'New oven', asked: 'second message', reads: [c.sam] })).text, /changed for oven, it needs Alex/);
  const down = createSteer({ db: c.db, complete: async () => { throw new Error('out'); }, log: {} });
  assert.match((await down.forTurn({ taskId: 2, title: 'x', asked: 'y', reads: [c.sam] })).text, /needs Alex's OK/);
});
test('words are split on the way in: the part not for everyone never reaches the work', async () => {
  const c = company();
  const sorts = createSorts({ db: c.db, complete: async () => JSON.stringify({ facts: [{ text: 'Bea is off 4 to 8 May', kind: 'Days off', details: ['dates'], everyone: true }, { text: 'Bea is off for an operation', kind: 'Absence reasons', health: true }, { text: 'Alex will not replace Con', kind: 'Plans' }], asks: [{ kind: 'Pay', details: [] }], clean: 'Bea is off 4 to 8 May' }) });
  const r = await sorts.takeIn({ text: 'raw', userId: c.alex, readers: [c.alex, c.sam] });
  assert.equal(r.words, 'Bea is off 4 to 8 May'); assert.equal(r.kept, 1); assert.equal(r.health, 1); assert.deepEqual(r.more, ['Pay']);
  assert.equal(K.facts(c.db).some((f) => /operation/.test(f.text)), false);
});

test('a task is seen by everyone whose job covers what it is about, details and all', () => {
  const c = company(); give(c, c.sam, [{ kind: 'Sales orders', level: 'some', leaves: ['price paid'] }]); give(c, c.bea, [{ kind: 'Sales orders', level: 'all' }]);
  const b = c.db.prepare('SELECT brand_id FROM teams LIMIT 1').get().brand_id;
  T.setPeople(c.db, b, [c.sam, c.bea], c.alex);
  const t = (ref, owner, asks) => { const id = Number(c.db.prepare("INSERT INTO tasks (ref, brand_id, title, brief, status, session_id, owner_id, created_at, updated_at) VALUES (?, ?, 'x', 'x', 'working', ?, ?, 1, 1)").run(ref, b, ref, owner).lastInsertRowid); K.setAbout(c.db, id, K.askedOf(c.db, owner, asks)); return K.readersOfTask(c.db, id); };
  assert.deepEqual(t('W-1', c.bea, [{ kind: 'Sales orders', details: ['items'] }]), [c.alex, c.sam, c.bea]);
  assert.deepEqual(t('W-2', c.bea, [{ kind: 'Sales orders', details: ['price paid'] }]), [c.alex, c.bea]);
  assert.deepEqual(t('W-3', c.sam, [{ kind: 'Pay', details: [], own: true }]), [c.alex, c.sam]);
  assert.deepEqual(t('W-4', c.sam, [{ kind: 'Supplier bills', details: ['amount'] }]), [c.alex, c.sam, c.bea]); // he gets nothing on it, so nobody is shut out
  K.setJob(c.db, c.alex, c.bea, 'Was orders'); K.setJob(c.db, c.alex, c.bea, 'Drives now');
  assert.equal(c.db.prepare('SELECT 1 FROM info_hidden h JOIN tasks t ON t.id = h.task_id WHERE t.ref = ? AND h.user_id = ?').get('W-1', c.bea), undefined); // she leads it
  give(c, c.sam, [{ kind: 'Sales orders', level: 'none' }]);
  assert.ok(c.db.prepare('SELECT 1 FROM info_hidden h JOIN tasks t ON t.id = h.task_id WHERE t.ref = ? AND h.user_id = ?').get('W-1', c.sam));
});

test('a question people would ask in private is seen by them and the owners only', async () => {
  const c = company();
  const sorts = createSorts({ db: c.db, complete: async () => JSON.stringify({ facts: [], asks: [], quiet: true, clean: 'Is Bea staying?' }) });
  const r = await sorts.takeIn({ text: 'Is Bea staying?', userId: c.sam, readers: [c.alex, c.sam, c.bea] });
  assert.equal(K.covers(c.db, c.alex, r.asked), true); assert.equal(K.covers(c.db, c.bea, r.asked), false);
});

test('an owner asking about somebody gets the whole answer, seen only by those who may have it', async () => {
  const c = company(); give(c, c.bea, [{ kind: 'Pay', level: 'all' }]);
  K.addFact(c.db, { kind: 'Plans', text: 'Sam goes in March', aboutId: c.sam }); K.addFact(c.db, { kind: 'Pay', text: 'Con is on 9' });
  const sorts = createSorts({ db: c.db, complete: async () => JSON.stringify({ facts: [], asks: [], clean: '' }) });
  const seen = async (text) => { const r = await sorts.takeIn({ text, userId: c.alex, readers: [c.alex, c.sam, c.bea] }); return [c.sam, c.bea].filter((u) => K.covers(c.db, u, r.asked)); };
  assert.deepEqual(await seen('Where are we with Sam?'), []); assert.deepEqual(await seen('What about Con?'), [c.bea]); assert.deepEqual(await seen('Where are the pans?'), [c.sam, c.bea]);
});

test('health details that are not kept leave the words everywhere, and their writer is told, never what it was', async () => {
  const c = company();
  const answer = (o) => createSorts({ db: c.db, complete: async () => JSON.stringify({ facts: [{ text: 'Ivy has a nut allergy', kind: 'Allergies', health: true }], asks: [], ...o }) });
  const all = [c.alex, c.sam]; const text = 'Lunch is at 12. Ivy has a nut allergy';
  assert.equal((await answer({ clean: 'Lunch is at 12.', bare: 'Lunch is at 12.' }).takeIn({ text, userId: c.sam, readers: all })).words, 'Lunch is at 12.');
  assert.equal((await answer({ clean: text, bare: 'Lunch is at 12.' }).takeIn({ text, userId: c.sam, readers: [c.sam], own: true })).words, 'Lunch is at 12.');
  for (const own of [true, false]) assert.equal((await answer({ clean: text, bare: text }).takeIn({ text, userId: c.sam, readers: own ? [c.sam] : all, own })).words, '');
  assert.equal(K.facts(c.db).length, 0);
  K.tell(c.db, c.sam, K.HEALTH_LEFT); assert.equal(K.toldTo(c.db, c.sam).length, 1); assert.equal(K.toldTo(c.db, c.alex).length, 0);
  const n = K.toldTo(c.db, c.sam)[0]; assert.doesNotMatch(n.text, /allergy|Ivy/); K.read(c.db, c.alex, n.id); assert.equal(K.toldTo(c.db, c.sam).length, 1); K.read(c.db, c.sam, n.id); assert.equal(K.toldTo(c.db, c.sam).length, 0);
});
test('an instruction begun on words that are then cut is never kept', async () => {
  const c = company(); K.addFact(c.db, { kind: 'Plans', text: 'Mill Road closes' });
  const s = createSteer({ db: c.db, complete: async () => '{"steer":[{"do":"hold","item":"Ivy allergy lunch","ask":"Alex"}]}' });
  const r = await s.forTurn({ taskId: 5, title: 'x', asked: 'Ivy allergy lunch', reads: [c.sam], later: true });
  const n = () => c.db.prepare('SELECT COUNT(*) n FROM info_steers').get().n;
  assert.match(r.text, /Ivy allergy lunch/); assert.equal(n(), 0); r.save(); assert.equal(n(), 1);
});
