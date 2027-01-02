import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureTag } from '../src/db.js';
import * as K from '../src/knows.js';
import { startKnows } from '../src/knowsrun.js';
import { createNotifier } from '../src/notify.js';
import { ensureProject } from '../src/projects.js';
import { setStrategy } from '../src/strategy.js';
import { deleteOwnAccount, insertPerson, removePerson } from '../src/people.js';
import * as T from '../src/teams.js';
import { mayLearn, mayReview, saveSkill } from '../src/teamuse.js';
import { quiet, setup } from './helpers.js';

// Alex owns the company. Sam and Bea work in Work, and only Sam in Finance, which is closed.
async function company(t, { since = 1 } = {}) {
  const { db, tasks, adapter } = setup(); t.after(() => tasks.stop());
  const add = (name, role = 'member') => { const p = insertPerson(db, { email: `${name.toLowerCase()}@x.test`, name, role, passHash: 'x' }); return Number(p.id ?? p); };
  const alex = add('Alex', 'admin'); db.prepare('UPDATE accounts SET owner_user_id = ? WHERE id = 1').run(alex); const [sam, bea] = [add('Sam'), add('Bea')];
  let work; T.startTeams(db, 'one', (n) => (work = ensureTag(db, n, 'brand').brand_id), alex); T.setStanding(db, alex, 'owner', alex); T.setPeople(db, work, [sam, bea], alex);
  const fin = ensureTag(db, 'Finance', 'brand').brand_id; T.saveTeam(db, fin, { entry: 'closed' }, alex); T.setPeople(db, fin, [sam], alex);
  for (const [k, v] of [['knows_on', '1'], ['knows_since', String(since)]]) db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(k, v);
  K.addKind(db, { name: 'Supplier bills', details: ['amount'] }); const give = (u) => { K.suggest(db, u, [{ kind: 'Supplier bills', level: 'all' }]); K.confirm(db, alex, u, K.stamp(K.rowsOf(db, u, 'suggested'))); };
  const SAY = 'Corvane is owed 900'; const complete = async (_s, u) => JSON.stringify({ facts: u.includes(SAY) ? [{ text: SAY, kind: 'Supplier bills', details: ['amount'] }] : [], asks: [], clean: 'Chase it', bare: u.includes(SAY) ? SAY : 'Chase it', slots: [] });
  tasks.message = async (ref) => ({ ref }); const k = startKnows({ db, tasks, adapter, complete, log: quiet });
  const task = (ref, team, owner, at = 5) => Number(db.prepare("INSERT INTO tasks (ref, brand_id, title, brief, status, session_id, owner_id, created_at, updated_at) VALUES (?, ?, 'x', 'x', 'done', ?, ?, ?, 1)").run(ref, team, `s-${ref}`, owner, at).lastInsertRowid);
  return { db, tasks, k, alex, sam, bea, work, fin, give, task, SAY, who: (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id), told: (u) => K.factsFor(db, [u]).map((f) => f.text) };
}
test('what is said in a closed workspace or a followed private task is told only to people who reach it, wherever it is now', async (t) => {
  const c = await company(t); c.give(c.sam); c.give(c.bea);
  const f = c.task('F-1', c.fin, c.sam); await c.tasks.message('F-1', c.SAY, { user: c.who(c.sam) });
  assert.deepEqual([c.told(c.sam), c.told(c.bea), c.told(c.alex)], [[c.SAY], [], [c.SAY]]); assert.equal(K.factsFor(c.db, [c.sam, c.bea]).length, 0);
  c.db.prepare('UPDATE tasks SET brand_id = ? WHERE id = ?').run(c.work, f); assert.deepEqual(c.told(c.bea), [c.SAY], 'moved where she reads it'); T.setPrivate(c.db, f, true, c.sam); assert.deepEqual(c.told(c.bea), [], 'made private');
  const p = c.task('P-1', c.work, c.sam); T.setPrivate(c.db, p, true, c.sam); c.db.prepare('INSERT INTO task_watchers (task_id, user_id, created_at) VALUES (?, ?, 1)').run(p, c.bea); c.db.prepare('DELETE FROM info_facts').run();
  await c.tasks.message('P-1', c.SAY, { user: c.who(c.sam) }); assert.deepEqual([c.told(c.bea), K.fullPicture(c.db).length], [[c.SAY], 0]); c.db.prepare('DELETE FROM task_watchers').run(); assert.deepEqual(c.told(c.bea), []); assert.deepEqual(c.told(c.alex), []);
});
test('work and files from before stay open to whoever had them, and a person can open a closed task to somebody', async (t) => {
  const c = await company(t, { since: 100 }); c.give(c.bea); const old = c.task('O-1', c.work, c.bea, 5); const fresh = c.task('N-1', c.work, c.bea, 500);
  await assert.rejects(c.tasks.message('O-1', c.SAY, { user: c.who(c.bea) }).then(() => { throw new Error(K.readersOfTask(c.db, old).includes(c.sam) ? 'still open' : 'closed'); }), /still open|hasn’t been sent/); assert.ok(K.readersOfTask(c.db, old).includes(c.sam));
  const file = (id, at, by, sent = null) => c.db.prepare("INSERT INTO files (id, source, path, name, mime, kind, size, status, uploaded_by, task_id, sent_with, created_at) VALUES (?, 'upload', '/x', 'a.pdf', 'x', 'pdf', 1, 'ok', ?, ?, ?, ?)").run(id, by, fresh, sent, at);
  file('was', 50, c.bea); file('now', 500, c.bea); file('made', 500, null, 'agent'); assert.deepEqual(['was', 'now', 'made'].map((x) => K.mayFile(c.db, c.sam, x)), [true, false, true]);
  K.setAbout(c.db, fresh, [{ kind: 'Supplier bills', details: ['amount'] }]); assert.ok(!K.readersOfTask(c.db, fresh).includes(c.sam)); assert.equal(K.mayFile(c.db, c.sam, 'made'), false);
  K.give(c.db, fresh, c.sam); assert.ok(K.readersOfTask(c.db, fresh).includes(c.sam)); K.rehide(c.db); assert.ok(K.readersOfTask(c.db, fresh).includes(c.sam), 'and it stays open');
});
test('what a routine makes is closed to whoever may not have what it holds', async (t) => {
  const c = await company(t); c.give(c.bea); const name = T.team(c.db, c.work).name; const { ref } = await c.tasks.create({ brand: name, title: 'Weekly bills', brief: c.SAY, start: false });
  const r = c.db.prepare('SELECT * FROM tasks WHERE ref = ?').get(ref); assert.equal(r.brief, c.SAY); const see = K.readersOfTask(c.db, r.id); assert.deepEqual([see.includes(c.alex), see.includes(c.bea), see.includes(c.sam)], [true, true, false]);
});
test('somebody can find and remove what they wrote whatever its kind, and leaving takes their part away', async (t) => {
  for (const leave of [removePerson, deleteOwnAccount]) {
    const c = await company(t); c.task('W-1', c.work, c.sam); await c.tasks.message('W-1', c.SAY, { user: c.who(c.sam) }).catch(() => {});
    K.addFact(c.db, { kind: 'Supplier bills', details: ['amount'], text: 'Mine', saidBy: 'Sam', saidId: c.sam, teamId: c.work }); K.addFact(c.db, { kind: 'Supplier bills', text: 'Own', saidBy: 'Sam', saidId: c.sam, ownId: c.sam });
    assert.ok(!c.told(c.sam).includes('Mine')); assert.ok(K.factsListed(c.db, c.sam).some((f) => f.text === 'Mine')); K.setJob(c.db, c.alex, c.sam, 'Runs the warehouse');
    leave(c.db, c.sam, leave === removePerson ? c.alex : undefined);
    for (const x of ['info_jobs', 'info_access']) assert.equal(c.db.prepare(`SELECT count(*) n FROM ${x} WHERE user_id = ?`).get(c.sam).n, 0, x);
    assert.equal(c.db.prepare("SELECT count(*) n FROM info_facts WHERE said_by = 'Sam' OR own_id = ?").get(c.sam).n, 0);
  }
});
test('a page passes as it is only when two looks, to its end, find nothing anybody reading may not have', async (t) => {
  const c = await company(t); const agent = c.db.prepare('SELECT * FROM agents ORDER BY id LIMIT 1').get(); K.addKind(c.db, { name: 'Stock', details: ['quantity'] });
  for (const u of [c.sam, c.bea]) { K.suggest(c.db, u, [{ kind: 'Stock', level: 'all' }]); K.confirm(c.db, c.alex, u, K.stamp(K.rowsOf(c.db, u, 'suggested'))); }
  const s = c.task('A-3', c.work, c.sam, 500); T.setPrivate(c.db, s, true, c.sam); c.task('A-4', c.work, c.sam, 500); c.task('A-5', c.work, c.alex, 500); T.setPrivate(c.db, c.db.prepare("SELECT id FROM tasks WHERE ref = 'A-5'").get().id, true, c.alex);
  const stock = { text: '40 pans', kind: 'Stock', details: ['quantity'] }; const bill = { text: 'Corvane are owed 900', kind: 'Supplier bills', details: ['amount'] }; let says; const look = (facts, holds) => { says = { facts, holds, asks: [], clean: '' }; };
  const k = startKnows({ db: c.db, tasks: c.tasks, adapter: {}, complete: async () => JSON.stringify(says), log: quiet }); k.pageOf = () => 0; const page = (w, text = 'page') => k.cut(agent, `s-${w}`, { tool: 'browser', text, page: true });
  for (const w of ['A-3', 'A-4']) {
    look([stock], [stock]); assert.deepEqual(await page(w), { ok: true, whole: true }, 'stock only: as it is, and never its picture');
    look([stock, bill], [stock, bill]); const r = await page(w); assert.match(r.text, /40 pans/); assert.doesNotMatch(r.text, /Corvane|900/); assert.equal(r.all, undefined);
    look([stock], [stock, bill]); assert.ok(!(await page(w)).whole, 'only the look at kinds saw it'); look([stock, bill], [stock]); assert.ok(!(await page(w)).whole, 'only the look at facts saw it');
    look([stock], undefined); assert.ok(!(await page(w)).whole, 'no clear answer'); look(undefined, [stock]); assert.ok(!(await page(w)).whole, 'no clear answer from the other look'); look([stock], [stock]); assert.ok(!(await page(w, 'x'.repeat(60_001))).whole, 'too long to read to its end');
    look([], [{ kind: 'Refunds', kind_about: 'Money given back', details: ['amount'] }]); assert.ok(!(await page(w)).whole);
  }
  assert.ok(K.kindNamed(c.db, 'Refunds'), 'the owner is asked who gets it'); look([bill], [bill]); assert.deepEqual(await page('A-5'), { ok: true, whole: true, all: true }, 'an owner alone');
});

test('a file from a connected account passes only where everybody reading is an owner', async (t) => {
  const c = await company(t); const agent = c.db.prepare('SELECT * FROM agents ORDER BY id LIMIT 1').get(); c.give(c.sam);
  const LAY = JSON.stringify({ records: [{ at: '', kind: 'Supplier bills', about: '', fields: { Total: 'amount' } }], plain: [] }); const k = startKnows({ db: c.db, tasks: c.tasks, adapter: {}, complete: async () => LAY, log: quiet });
  const a = c.task('A-1', c.work, c.alex, 500); T.setPrivate(c.db, a, true, c.alex); const s = c.task('A-2', c.work, c.sam, 500); T.setPrivate(c.db, s, true, c.sam); const body = { tool: 'x', text: JSON.stringify({ Total: 5 }) };
  await k.cut(agent, 's-A-1', body); await new Promise((r) => setTimeout(r, 50)); assert.equal((await k.cut(agent, 's-A-1', body)).all, true); const sam = await k.cut(agent, 's-A-2', body); assert.equal(sam.ok, true); assert.equal(sam.all, undefined);
});
test('work that grows out of a closed task stays closed, and what a routine makes that can’t be sorted starts private', async (t) => {
  const c = await company(t); c.give(c.bea); const from = c.task('B-1', c.work, c.bea, 500); K.setAbout(c.db, from, [{ kind: 'Supplier bills', details: ['amount'] }]); const name = T.team(c.db, c.work).name;
  const { ref } = await c.tasks.create({ brand: name, title: 'Chase it', brief: 'Chase it', start: false, onSaved: (id) => K.sameAbout(c.db, from, id) });
  const see = K.readersOfTask(c.db, c.db.prepare('SELECT id FROM tasks WHERE ref = ?').get(ref).id); assert.deepEqual([see.includes(c.bea), see.includes(c.sam)], [true, false]);
  let n = 0; const e = await company(t); const no = async () => { if (!n++) throw Object.assign(new Error('declined'), { declined: true }); return 'no'; };
  startKnows({ db: e.db, tasks: e.tasks, adapter: {}, complete: no, log: quiet });
  const made = await e.tasks.create({ brand: T.team(e.db, e.work).name, title: 'The password', brief: 'The password', start: false }); const id = e.db.prepare('SELECT id FROM tasks WHERE ref = ?').get(made.ref).id; assert.equal(T.isPrivate(e.db, id), true);
});
test('other owners are still told when an owner opens a private task, on or off', async (t) => {
  for (const on of [false, true]) {
    const c = await company(t); if (!on) c.db.prepare("DELETE FROM meta WHERE key IN ('knows_on', 'knows_since')").run();
    const kay = insertPerson(c.db, { email: 'kay@x.test', name: 'Kay', role: 'admin', passHash: 'x' }); const kid = Number(kay.id ?? kay); T.setStanding(c.db, kid, 'owner', c.alex);
    const id = c.task('Z-1', c.work, c.sam, 500); T.setPrivate(c.db, id, true, c.sam); const asked = [];
    const n = createNotifier({ db: c.db, telegram: { on: false, send: async () => false }, mailer: { on: true, send: async (m) => (asked.push(JSON.stringify(m)), true) }, baseUrl: 'https://app.test', vapid: {}, log: quiet, quietEveryMs: 0 });
    c.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('quiet_hours', '')").run(); const tell = n.tell.bind(n); n.tell = (task, line, ids, kind) => { asked.push(`${task.title} -> ${ids}`); return tell(task, line, ids, kind); }; await n.privateOpened({ ...c.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) }, { by: c.alex, why: 'Cover' });
    assert.ok(asked.some((x) => x.includes('A private task of Sam') && x.startsWith('{')), `on: ${on}: ${asked.join(' | ')}`);
  }
});

test('a kind everybody here has isn’t given to somebody from outside by way of a page', async (t) => {
  const c = await company(t); const agent = c.db.prepare('SELECT * FROM agents ORDER BY id LIMIT 1').get(); K.addKind(c.db, { name: 'Shift times', details: ['start'], openAll: true });
  const row = { text: 'Early starts at 6', kind: 'Shift times', details: ['start'] }; const k = startKnows({ db: c.db, tasks: c.tasks, adapter: {}, complete: async () => JSON.stringify({ facts: [row], holds: [row], asks: [], clean: '', open: true }), log: quiet }); k.pageOf = () => 0;
  const id = c.task('G-1', c.work, c.sam, 500); T.setPrivate(c.db, id, true, c.sam); const page = () => k.cut(agent, 's-G-1', { tool: 'browser', text: 'page', page: true });
  assert.deepEqual(await page(), { ok: true, whole: true }); T.setStanding(c.db, c.sam, 'outside', c.alex); assert.ok(T.isOutside(c.db, c.sam), 'he is from outside now');
  const r = await page(); assert.ok(!r.whole); assert.doesNotMatch(r.text || '', /Early starts/);
});

test('what an agent saves for everybody’s work to read holds only what is for everybody, whoever may have it today', async (t) => {
  const c = await company(t); const bill = { text: c.SAY, kind: 'Supplier bills', details: ['amount'] }; let looks = 0; let holds;
  const k = startKnows({ db: c.db, tasks: c.tasks, adapter: {}, complete: async (_s, u) => { looks++; const f = u.includes(c.SAY) ? [bill] : []; return JSON.stringify({ facts: f, holds: holds === undefined ? f : holds, asks: [], clean: '' }); }, log: quiet });
  const name = T.team(c.db, c.work).name; const no = /wasn’t saved/; const rule = (text, x = {}) => k.mayStand('rule_set', { brand: name, step: 'Bills > Pay', text, ...x });
  assert.match(await rule(c.SAY), no); assert.match(await k.mayStand('team_skill_save', { name: 'Bills', body: `One\n${c.SAY}` }), no); assert.match(await k.mayStand('process_set', { brand: 'group', steps: [{ name: c.SAY }] }), no);
  assert.equal(await rule('Be polite', { owner_words: c.SAY }), null, 'his own words are kept for owners'); assert.equal(await k.mayStand('strategy_set', { brand: name, vision: c.SAY }), null, 'only owners read that');
  // A line that stands in the owners' part of a strategy is no reason to let it into the part everybody's work reads.
  setStrategy(c.db, { brand: name, vision: c.SAY }); assert.match(await k.mayStand('strategy_set', { brand: name, values: c.SAY }), no); assert.match(await k.mayStand('strategy_set', { brand: name, rules: c.SAY }), no);
  assert.match(await k.mayStand('task_create', { brand: name, title: 'x', project: c.SAY }), no); assert.match(await k.mayStand('task_update', { ref: 'x', add_tags: [c.SAY] }), no);
  const made = (brand) => ensureProject(c.db, c.SAY, brand); made(c.fin); assert.match(await k.mayStand('task_create', { brand: name, title: 'x', project: c.SAY }), no, 'one of that name in a workspace they can’t open');
  made(c.work); looks = 0; assert.equal(await k.mayStand('task_create', { brand: name, title: 'x', project: c.SAY }), null, 'already here'); assert.equal(looks, 0);
  looks = 0; assert.equal(await k.mayStand('task_create', { brand: name, title: c.SAY, tags: [name] }), null); assert.equal(await rule(c.SAY, { id: 1, remove: true }), null); assert.equal(looks, 0, 'no new name, or something going: nothing to look at');
  holds = null; assert.match(await rule('Be polite'), no, 'no clear answer'); holds = undefined;
  c.give(c.sam); c.give(c.bea); assert.match(await rule(c.SAY), no, 'all of them may have it today, and whoever joins may not'); c.db.prepare("UPDATE info_kinds SET open_all = 1 WHERE name = 'Supplier bills'").run(); assert.equal(await rule(c.SAY), null, 'for everybody');
  c.db.prepare("DELETE FROM meta WHERE key = 'knows_on'").run(); looks = 0; assert.equal(await rule('x'), null); assert.equal(looks, 0, 'off: nothing is looked at');
});

test('what an owner says for some people reaches them, though the app made the task itself private', async (t) => {
  const c = await company(t); c.give(c.bea); c.tasks.message = async () => ({}); let sent = null;
  const ask = { start: async (text, o) => { sent = { text, o }; return { id: o.id }; } };
  const look = (u) => (u.includes(c.SAY) ? [{ text: c.SAY, kind: 'Supplier bills', details: ['amount'] }] : []);
  startKnows({ db: c.db, tasks: c.tasks, ask, adapter: {}, complete: async (_s, u) => JSON.stringify({ facts: look(u), holds: look(u), asks: [], clean: '' }), log: quiet });
  await ask.begin(c.SAY, { userId: c.alex, team: c.work }); assert.equal(sent.o.own, true, 'the task is his alone');
  const id = c.task('AS-1', c.work, c.alex, 500); T.setPrivate(c.db, id, true, c.alex); c.db.prepare('SELECT 1').get();
  assert.deepEqual([c.told(c.bea), c.told(c.sam)], [[c.SAY], []]); assert.equal(c.db.prepare('SELECT task_id FROM info_facts').get().task_id, null);
  c.db.prepare('DELETE FROM info_facts').run(); await ask.begin(c.SAY, { userId: c.alex, team: c.work, own: true }); assert.deepEqual(c.told(c.bea), [], 'chosen private: his alone');
});

test('two people who say the same thing can each remove what they said', async (t) => {
  const c = await company(t); c.give(c.bea); for (const [n, id] of [['Sam', c.sam], ['Bea', c.bea], ['Bea', c.bea]]) K.addFact(c.db, { kind: 'Supplier bills', details: ['amount'], text: c.SAY, saidBy: n, saidId: id, teamId: c.work });
  for (const u of [c.sam, c.bea]) assert.equal(K.facts(c.db).filter((f) => f.said_id === u).length, 1);
});
test('watching a task yourself doesn’t keep it open once what it is about is taken away', async (t) => {
  const c = await company(t); c.give(c.bea); const id = c.task('V-1', c.work, c.sam, 500); K.setAbout(c.db, id, [{ kind: 'Supplier bills', details: ['amount'] }]);
  await c.tasks.assign('V-1', { add_watchers: [String(c.bea)] }, { by: c.who(c.bea) }); assert.equal(c.db.prepare('SELECT count(*) n FROM info_given WHERE user_id = ?').get(c.bea).n, 0);
  await c.tasks.assign('V-1', { add_watchers: [String(c.bea)] }, { by: c.who(c.sam) }); assert.equal(c.db.prepare('SELECT count(*) n FROM info_given WHERE user_id = ?').get(c.bea).n, 1, 'put on by somebody else: it lasts');
});

test('what the agent learns is saved where its words are looked at, never in its own skill files', async (t) => {
  const c = await company(t); const agent = c.db.prepare('SELECT * FROM agents ORDER BY id LIMIT 1').get(); const id = c.task('L-1', c.work, c.sam, 500); const save = () => saveSkill(c.db, { uid: c.sam, at: id, agent }, { name: 'greeting', about: 'How we greet', body: 'Be polite' });
  const no = mayLearn(c.db, agent, 's-L-1'); assert.equal(no.ok, false); assert.match(no.why, /team_skill_save/); assert.equal(save().saved, 'new', 'and it isn’t sent back to skill_manage'); const r = mayReview(c.db, agent, 's-L-1'); assert.equal(r.ok, true); assert.ok(r.work, 'a look back gets a key, so it saves the same way');
  c.db.prepare("DELETE FROM meta WHERE key = 'knows_on'").run(); assert.equal(mayLearn(c.db, agent, 's-L-1').ok, true, 'off: as before'); assert.throws(save, /skill_manage/);
});
