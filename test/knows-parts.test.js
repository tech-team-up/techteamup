import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, quiet } from './helpers.js';
import * as K from '../src/knows.js';
import { intakeInstructions } from '../src/ask.js';
import { runFailure } from '../src/ratelimit.js';
import * as T from '../src/teams.js';
import { insertPerson } from '../src/people.js';
import { createSorts } from '../src/sorts.js';
import { createRecords } from '../src/records.js';
import { knowsRoutes, startKnows } from '../src/knowsrun.js';
import { minePage, ownerPage } from '../src/knowsviews.js';
import { mayLearn, memoryFor, mayUse, saveSkill, workOf } from '../src/teamuse.js';

function company() {
  const { db } = setup();
  const add = (name, role = 'member') => { const p = insertPerson(db, { email: `${name.toLowerCase()}@x.test`, name, role, passHash: 'x' }); return p.id ?? p; };
  const alex = add('Alex', 'admin'); const sam = add('Sam'); const bea = add('Bea');
  let team; T.startTeams(db, 'one', (n) => (team = Number(db.prepare("INSERT INTO brands (key, name, next_num) VALUES ('WORK', ?, 1)").run(n).lastInsertRowid)), alex);
  T.setStanding(db, alex, 'owner', alex); K.setupKnows(db);
  const task = (ref, owner, priv = false) => { const id = Number(db.prepare("INSERT INTO tasks (ref, brand_id, title, brief, status, session_id, owner_id, created_at, updated_at) VALUES (?, ?, 'x', 'x', 'working', ?, ?, 1, 1)").run(ref, team, `s-${ref}`, owner).lastInsertRowid); if (priv) T.setPrivate(db, id, true, owner); return id; };
  const on = () => db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('knows_on', '1')").run();
  return { db, alex, sam, bea, team, task, on };
}
const give = (c, uid, rows) => { K.suggest(c.db, uid, rows); K.confirm(c.db, c.alex, uid, K.stamp(K.rowsOf(c.db, uid, 'suggested'))); };
const INVOICES = { page: 1, total_owed: 900, Invoices: [{ Type: 'ACCREC', Contact: { Name: 'Lowe' }, AmountDue: 90, Lines: [{ Item: 'pans', Cost: 4 }] }, { Type: 'ACCPAY', Contact: { Name: 'Corvane', Bank: '10442917' }, AmountDue: 810, Lines: [] }] };
const LAYOUT = JSON.stringify({ records: [
  { at: 'Invoices[]', kind: 'Customer invoices', about: '', when: { field: 'Type', is: 'ACCREC' }, fields: { Type: 'type', 'Contact.Name': 'customer', AmountDue: 'amount', 'Lines[].Item': 'items', 'Lines[].Cost': 'cost' } },
  { at: 'Invoices[]', kind: 'Supplier bills', about: '', when: { field: 'Type', is: 'ACCPAY' }, fields: { Type: 'type', 'Contact.Name': 'supplier', 'Contact.Bank': 'bank details', AmountDue: 'amount' } }], plain: ['page'] });

test('one look-up mixing customers and suppliers is cut by kind and detail, and an owner gets it whole', async () => {
  const c = company(); let asked = 0; const r = createRecords({ db: c.db, complete: async () => { asked++; return LAYOUT; }, log: quiet });
  const go = (...uids) => r.trim({ tool: 'mcp__xero__find_invoices', text: JSON.stringify(INVOICES), uids });
  assert.equal((await go(c.alex)).text, JSON.stringify(INVOICES)); assert.equal(asked, 1);
  assert.deepEqual(JSON.parse((await go(c.sam)).text), { page: 1, Invoices: [] }); // nobody has decided on these kinds yet
  give(c, c.sam, [{ kind: 'Customer invoices', level: 'some', leaves: ['cost'] }, { kind: 'Supplier bills', level: 'none' }]);
  const got = await go(c.sam);
  assert.deepEqual(JSON.parse(got.text), { page: 1, Invoices: [{ Type: 'ACCREC', Contact: { Name: 'Lowe' }, AmountDue: 90, Lines: [{ Item: 'pans' }] }] });
  assert.doesNotMatch(got.text, /900|Corvane|10442917/); assert.match(got.full, /10442917/); assert.equal(asked, 1);
  give(c, c.bea, [{ kind: 'Customer invoices', level: 'all' }, { kind: 'Supplier bills', level: 'some', leaves: ['bank details'] }]);
  assert.match((await go(c.bea)).text, /Corvane/); assert.doesNotMatch((await go(c.bea)).text, /10442917/); assert.doesNotMatch((await go(c.bea, c.sam)).text, /Corvane/);
});
test('a field a system adds later, a record of a new type and an answer that is not data reach owners only', async () => {
  const c = company(); let layout = LAYOUT; const r = createRecords({ db: c.db, complete: async () => layout, log: quiet });
  const go = async (v) => (await r.trim({ tool: 't', text: typeof v === 'string' ? v : JSON.stringify(v), uids: [c.sam] })).text;
  await go(INVOICES); give(c, c.sam, [{ kind: 'Customer invoices', level: 'some', leaves: ['cost'] }]);
  layout = LAYOUT.replace('"AmountDue":"amount","Lines[].Item"', '"AmountDue":"amount","Margin":"profit","Lines[].Item"');
  assert.doesNotMatch(await go({ Invoices: [{ ...INVOICES.Invoices[0], Margin: '41%' }] }), /41%/);
  assert.equal(K.undecided(c.db, c.sam).some((k) => k.name === 'Customer invoices'), true); // so an owner is asked
  assert.doesNotMatch(String(await go({ Invoices: [{ ...INVOICES.Invoices[0], Type: 'SECRET' }] })), /Lowe/);
  assert.equal(await go('Lowe owe 90'), null);
  layout = 'no idea'; assert.equal(await go({ other: [{ a: 1 }] }), null);
});
test('the add-on gets a cut answer for the work it is in, whole when off, nothing for a conversation nobody knows', async () => {
  const c = company(); const k = startKnows({ db: c.db, complete: async () => LAYOUT, log: quiet }); c.task('W-1', c.sam); c.task('W-2', c.alex, true);
  const agent = c.db.prepare('SELECT * FROM agents ORDER BY id LIMIT 1').get(); const body = { tool: 'x', text: JSON.stringify(INVOICES) };
  assert.equal(workOf(c.db, agent, 's-W-1').uid, c.sam);
  assert.deepEqual(await k.cut(agent, 's-W-1', body), { ok: true, whole: true }); c.on();
  assert.doesNotMatch((await k.cut(agent, 's-W-1', body)).text, /Lowe|Corvane/);
  assert.deepEqual(await k.cut(agent, 's-W-2', body), { ok: true, whole: true, all: true });
  assert.deepEqual(await k.cut(agent, 'made-up', body), { ok: false });
});
test('memory: shared work is recalled in that work alone, a person’s own only where nobody else reads', () => {
  const c = company(); const w = c.task('W-1', c.bea); const p = c.task('W-2', c.sam, true);
  const before = T.memoryScopes(c.db, c.bea, w); assert.ok(before.read.includes(T.scopeOf(c.team))); c.on();
  assert.deepEqual(T.memoryScopes(c.db, c.bea, w), { keep: `task-${w}-1`, read: [`task-${w}-1`] }); assert.equal(T.memoryPlace(c.db, c.bea, w).id, `task-${w}-1`);
  // What the agent's add-on is told, asked the way it asks: an error here leaves the agent with no memory at all.
  const told = memoryFor(c.db, c.db.prepare('SELECT * FROM agents ORDER BY id LIMIT 1').get(), c.db.prepare('SELECT session_id s FROM tasks WHERE id = ?').get(w).s);
  assert.equal(told.keep, `task-${w}-1`); assert.ok(told.facts.some((f) => f.id === `task-${w}-1`));
  c.db.prepare('UPDATE tasks SET created_at = 99 WHERE id = ?').run(w); assert.deepEqual(T.memoryScopes(c.db, c.bea, w).read, [`task-${w}-2r`]); // another task under the same number
  assert.deepEqual(T.memoryScopes(c.db, c.sam, p), { keep: T.ownScope(c.sam), read: [T.ownScope(c.sam)] }); assert.equal(T.memoryPlace(c.db, c.sam, p), null);
});
test('the signed-in browser opens for anybody’s work, as its pages are cut, and for nobody’s work it stays shut', () => {
  const c = company(); const agent = c.db.prepare('SELECT * FROM agents ORDER BY id LIMIT 1').get(); c.task('W-1', c.sam); c.task('W-2', c.sam, true);
  c.db.prepare("INSERT INTO agent_connections (agent_id, name, used_by, seen_at) VALUES (?, 'web-browser', 'everyone', 1)").run(agent.id); c.on();
  for (const w of ['s-W-1', 's-W-2']) assert.equal(mayUse(c.db, agent, w, 'web-browser').ok, true);
  assert.equal(mayUse(c.db, agent, 's-unknown', 'web-browser').ok, false);
  c.db.prepare("INSERT INTO agent_connections (agent_id, name, used_by, seen_at) VALUES (?, 'books', 'everyone', 1)").run(agent.id); assert.equal(mayUse(c.db, agent, 's-W-1', 'books').ok, true); assert.equal(mayUse(c.db, agent, 's-unknown', 'books').ok, false, 'nobody’s work: not called at all'); for (let i = 0; i < 2; i++) assert.equal(mayUse(c.db, agent, 's-unknown', 'web').ok, true, 'public pages stay open');
  c.db.prepare("UPDATE meta SET value = '0' WHERE key = 'knows_on'").run(); assert.equal(mayUse(c.db, agent, 's-unknown', 'books').ok, true, 'off: as before'); c.on();
  c.db.prepare("UPDATE agent_connections SET used_by = 'owners'").run(); assert.equal(mayUse(c.db, agent, 's-W-1', 'web-browser').ok, false, 'an owner’s choice of who uses it still counts');
});
test('every way in is sorted: a message, a task somebody adds and an ask; taps and everything while off are not', async () => {
  const c = company(); const w = c.task('W-1', c.bea); const sent = []; const cut = JSON.stringify({ facts: [{ text: 'Jude is on 16', kind: 'Pay', details: ['rate'] }], asks: [], clean: 'Rota is done.', bare: 'Rota is done. Jude is on 16' });
  const tasks = { knowsBy() {}, message: async (ref, text, o) => { sent.push(['message', text, o]); return { ref }; }, create: async (a) => { sent.push(['create', a.title]); return { ref: 'W-1' }; } };
  const ask = { start: (text, o) => { sent.push(['ask', text, o]); return o.id; } };
  startKnows({ db: c.db, tasks, ask, complete: async () => cut, log: quiet }); const raw = 'Rota is done. Jude is on 16'; const said = () => sent.pop();
  await tasks.message('W-1', raw, { user: { id: c.bea } }); assert.equal(said()[1], raw); await ask.begin(raw, { userId: c.bea, team: c.team }); assert.equal(said()[1], raw); assert.equal(K.facts(c.db).length, 0); c.on();
  await tasks.message('W-1', raw, { user: { id: c.bea } }); assert.equal(said()[1], 'Rota is done.'); await tasks.message('W-1', raw, { via: 'Telegram' }); assert.equal(said()[1], 'Rota is done.');
  await ask.begin(raw, { userId: c.bea, team: c.team }); assert.equal(said()[1], 'Rota is done.'); await tasks.create({ brand: 'WORK', title: raw, by: { id: c.bea } }); assert.equal(said()[1], 'Rota is done.');
  await tasks.message('W-1', 'Yes', { tap: true }); assert.equal(said()[1], 'Yes'); assert.equal(K.facts(c.db).length, 1); assert.ok(w);
});

test('a kind opens to everybody only when a second look agrees, and an owner can close it again', async () => {
  const c = company();
  let second = false;
  const complete = async (sys) => (/open to every person/.test(sys) ? JSON.stringify({ open: second }) : JSON.stringify({ facts: [{ text: second ? 'Doors open at 7' : 'Lowe owe 900', kind: second ? 'Opening hours' : 'Money owed', everyone: true }], asks: [], clean: 'x' }));
  const s = createSorts({ db: c.db, complete });
  const f = () => K.factsFor(c.db, [c.sam]).length;
  await s.takeIn({ text: 'a', userId: c.alex, readers: [c.alex] });
  assert.equal(f(), 0);
  second = true;
  await s.takeIn({ text: 'b', userId: c.alex, readers: [c.alex] });
  assert.equal(f(), 1);
  assert.throws(() => K.setOpen(c.db, c.sam, ['Money owed'], []), /owner/);
  K.setOpen(c.db, c.alex, [], ['Opening hours']);
  assert.equal(f(), 0);
  assert.equal(K.undecided(c.db, c.sam).length, 2);
});

test('an answer wrapped as text inside text is still cut, and one long field is never passed on by its name', async () => {
  const c = company();
  const r = createRecords({ db: c.db, complete: async () => LAYOUT.replaceAll('Invoices[]', 'result.Invoices[]').replace('"page"', '"result.page"'), log: quiet });
  const text = JSON.stringify({ result: JSON.stringify(INVOICES) });
  await r.trim({ tool: 't', text, uids: [c.sam] });
  give(c, c.sam, [{ kind: 'Customer invoices', level: 'all' }]);
  const got = (await r.trim({ tool: 't', text, uids: [c.sam] })).text;
  assert.match(got, /Lowe/);
  assert.doesNotMatch(got, /Corvane|10442917|total_owed/);
  const long = { result: { ...INVOICES, Invoices: [{ ...INVOICES.Invoices[0], AmountDue: 'x'.repeat(2000) }] } };
  assert.doesNotMatch((await r.trim({ tool: 't', text: JSON.stringify(long), uids: [c.sam] })).text, /xxx/);
});
test('work only its lead has written on closes to people who may not have what it now holds; once others join, the answer is cut', async () => {
  const c = company();
  const k = startKnows({ db: c.db, complete: async () => LAYOUT, log: quiet });
  const agent = c.db.prepare('SELECT * FROM agents ORDER BY id LIMIT 1').get();
  T.setPeople(c.db, c.team, [c.sam, c.bea], c.alex);
  c.on();
  const w = c.task('W-1', c.alex);
  const x = c.task('W-2', c.alex);
  const body = { tool: 'x', text: JSON.stringify(INVOICES) };
  assert.ok(K.readersOfTask(c.db, w).includes(c.sam));
  const first = await k.cut(agent, 's-W-1', body); assert.match(first.text, /^Right now only the person you are working for/); assert.doesNotMatch(first.text, /Sam|Bea|because/, 'no names and no reason'); assert.match(first.text, /Corvane/); assert.ok(!first.all);
  assert.deepEqual(K.readersOfTask(c.db, w), [c.alex]);
  assert.deepEqual(await k.cut(agent, 's-W-1', body), { ok: true, whole: true, all: true }, 'said once: after that he is the only one reading');
  c.db.prepare('INSERT INTO task_watchers (task_id, user_id, created_at) VALUES (?, ?, 1)').run(x, c.sam);
  assert.doesNotMatch((await k.cut(agent, 's-W-2', body)).text, /Corvane/);
  assert.ok(K.readersOfTask(c.db, x).includes(c.sam));
});

test('a page read for one person in work others read carries only what all of them may have', async () => {
  const c = company();
  const facts = [{ text: 'Doors open at 7', kind: 'Opening hours', details: [] }, { text: 'Balance is 18,400', kind: 'Bank', details: [] }];
  const k = startKnows({ db: c.db, complete: async () => JSON.stringify({ facts, asks: [], clean: '' }), log: quiet });
  const agent = c.db.prepare('SELECT * FROM agents ORDER BY id LIMIT 1').get();
  T.setPeople(c.db, c.team, [c.sam, c.bea], c.alex);
  K.addKind(c.db, { name: 'Opening hours', openAll: true });
  K.addKind(c.db, { name: 'Bank' });
  c.on();
  c.task('W-1', c.bea);
  c.task('W-2', c.bea, true);
  const got = (await k.cut(agent, 's-W-1', { tool: 'browser', text: 'page words 18,400', page: true })).text;
  assert.match(got, /say it’s connected and stop there/, 'a sign-in check can answer, though part of the page is held back');
  assert.match(got, /Doors open/);
  assert.doesNotMatch(got, /18,400/);
  assert.doesNotMatch((await k.cut(agent, 's-W-2', { tool: 'browser', text: 'x', page: true })).text, /18,400/, 'alone, and it is the company’s: cut as well');
  k.pageOf = () => c.bea; assert.deepEqual(await k.cut(agent, 's-W-2', { tool: 'browser', text: 'x', page: true }), { ok: true, whole: true, all: true }, 'her own browser, and only she reads it');
  assert.doesNotMatch((await k.cut(agent, 's-W-1', { tool: 'browser', text: 'x', page: true })).text, /18,400/, 'her own browser, in work others read');
});

test('a total kept back doesn’t take the records inside it with it', async () => {
  const c = company();
  const l = JSON.parse(LAYOUT);
  l.records.push({ at: '', kind: 'Invoice totals', about: '', fields: { total_owed: 'total' } });
  const r = createRecords({ db: c.db, complete: async () => JSON.stringify(l), log: quiet });
  const go = async () => (await r.trim({ tool: 't', text: JSON.stringify(INVOICES), uids: [c.sam] })).text;
  await go();
  give(c, c.sam, [{ kind: 'Supplier bills', level: 'some', leaves: ['bank details'] }, { kind: 'Invoice totals', level: 'none' }]);
  const got = await go();
  assert.match(got, /Corvane/);
  assert.doesNotMatch(got, /900|10442917|Lowe/);
});

test('a column of another kind inside a record is judged by that kind, even for somebody with all of the record', async () => {
  const c = company();
  const l = JSON.parse(LAYOUT);
  l.records[1].fields['Contact.Bank'] = 'Bank details > account number';
  const r = createRecords({ db: c.db, complete: async () => JSON.stringify(l), log: quiet });
  const go = async (u) => (await r.trim({ tool: 't', text: JSON.stringify(INVOICES), uids: [u] })).text;
  await go(c.sam);
  give(c, c.sam, [{ kind: 'Supplier bills', level: 'all' }, { kind: 'Bank details', level: 'none' }]);
  give(c, c.bea, [{ kind: 'Supplier bills', level: 'all' }, { kind: 'Bank details', level: 'all' }]);
  assert.match(await go(c.sam), /Corvane/);
  assert.doesNotMatch(await go(c.sam), /10442917/);
  assert.match(await go(c.bea), /10442917/);
});

test('WhatsApp messages in work others read come as what all of them may have; one person’s own work gets them whole', async () => {
  const c = company();
  const facts = [{ text: 'Doors open at 7', kind: 'Opening hours', details: [] }, { text: 'Bank wants an answer', kind: 'Bank', details: [] }];
  const k = startKnows({ db: c.db, complete: async () => JSON.stringify({ facts, asks: [], clean: '' }), log: quiet });
  T.setPeople(c.db, c.team, [c.sam, c.bea], c.alex);
  K.addKind(c.db, { name: 'Opening hours', openAll: true });
  K.addKind(c.db, { name: 'Bank' });
  const d = { messages: [{ chat: 'Bank and Alex', text: 'x' }] };
  const [w, p] = [c.task('W-1', c.bea), c.task('W-2', c.bea, true)];
  assert.equal(await k.chats({ userId: c.bea }, w, d), d);
  c.on();
  assert.deepEqual((await k.chats({ userId: c.bea }, w, d)).said, ['Doors open at 7']);
  assert.equal(JSON.stringify(await k.chats({ userId: c.bea }, w, d)).includes('Bank'), false);
  assert.equal(await k.chats({ userId: c.bea }, p, d), d);
  assert.deepEqual((await k.chats(null, null, d)).said, []);
});

test('nothing is learned as a skill from work some of the workspace can’t see, and it is from work they all see', async () => {
  const c = company();
  T.setPeople(c.db, c.team, [c.sam, c.bea], c.alex);
  const agent = c.db.prepare('SELECT * FROM agents ORDER BY id LIMIT 1').get();
  const [open, shut] = [c.task('W-1', c.bea), c.task('W-2', c.bea)];
  c.on();
  K.addKind(c.db, { name: 'Pay' });
  give(c, c.bea, [{ kind: 'Pay', level: 'all' }]);
  K.setAbout(c.db, shut, [{ kind: 'Pay', details: [] }]);
  assert.equal(K.readersOfTask(c.db, shut).includes(c.sam), false);
  const skill = { name: 'Payroll run', about: 'How payroll is run', body: 'Steps' };
  assert.throws(() => saveSkill(c.db, { uid: c.bea, at: shut, agent }, skill), /fewer people/);
  assert.equal(mayLearn(c.db, agent, 's-W-2').ok, false);
  assert.equal(T.teachesTeam(c.db, c.bea, open), c.team);
});

test('what only an owner has opened is learned all the same, and they never wait for it', async () => {
  const c = company(); let done; const r = createRecords({ db: c.db, complete: () => new Promise((ok) => { done = () => ok(LAYOUT); }), log: quiet });
  const got = await r.trim({ tool: 't', text: JSON.stringify(INVOICES), uids: [c.alex] });
  assert.equal(got.text, JSON.stringify(INVOICES)); assert.equal(K.kindNamed(c.db, 'Supplier bills'), null);
  done(); assert.equal(await got.learned, true);
  give(c, c.sam, [{ kind: 'Customer invoices', level: 'all' }]);
  assert.equal(K.undecided(c.db, c.sam).some((k) => k.name === 'Supplier bills'), true); // so it is decided before Sam asks
  for (const text of ['not data', JSON.stringify({ error: 'down' })]) assert.equal(await (await r.trim({ tool: 't', text, uids: [c.alex] })).learned, false);
});
test('switching it on has the agent see what each shared system holds, once, in work only the owner reads', async () => {
  const c = company(); const made = []; const tasks = { knowsBy() {}, create: async (o) => { made.push(o); return { ref: `W-${made.length}` }; } };
  const k = startKnows({ db: c.db, tasks, complete: async () => 'OK', log: quiet }); const agent = c.db.prepare('SELECT id FROM agents ORDER BY id LIMIT 1').get().id;
  const conn = (name, used) => { c.db.prepare('INSERT INTO agent_connections (agent_id, name, seen_at, used_by) VALUES (?, ?, 1, ?)').run(agent, name, used); if (used === 'teams') c.db.prepare('INSERT INTO agent_connection_teams (agent_id, name, brand_id) VALUES (?, ?, ?)').run(agent, name, c.team); };
  conn('xero', 'teams'); conn('mail', 'owners'); conn('web-browser', 'teams');
  await k.setOn(c.alex, true);
  assert.equal(made.length, 1); assert.match(made[0].brief, /xero/); assert.doesNotMatch(made[0].brief, /mail|web-browser/); assert.equal(made[0].isPrivate, true); assert.equal(made[0].owner, String(c.alex));
  await k.meet(c.alex); assert.equal(made.length, 1);
  conn('linnworks', 'teams'); assert.equal(await k.meet(c.sam), null); await k.meet(c.alex);
  assert.equal(made.length, 2); assert.match(made[1].brief, /linnworks/); assert.doesNotMatch(made[1].brief, /xero/);
});

test('what is new for several people is read once and agreed once; what changed meanwhile waits', async () => {
  const c = company(); c.on(); const bea = c.bea ?? c.alex;
  const rows = (u, list) => K.suggest(c.db, u, list);
  for (const u of [c.sam, bea]) { rows(u, [{ kind: 'Customer invoices', level: 'all' }]); }
  const people = c.db.prepare('SELECT id, name FROM users').all().map((p) => ({ ...p, owner: p.id === c.alex }));
  K.addKind(c.db, { name: 'Customer invoices', details: ['customer', 'amount'] }); K.addKind(c.db, { name: 'Supplier rebates', details: ['percentage'] });
  const staff = people.filter((p) => !p.owner).slice(0, 2).map((p) => p.id); assert.equal(staff.length, 2);
  for (const u of staff) { rows(u, [{ kind: 'Customer invoices', level: 'all' }]); K.confirm(c.db, c.alex, u, K.stamp(K.rowsOf(c.db, u, 'suggested'))); rows(u, [{ kind: 'Supplier rebates', level: u === staff[0] ? 'all' : 'none' }]); }
  const html = ownerPage(c.db, people, {});
  assert.equal(html.split('Yes to all of this').length, 2); assert.match(html, /Supplier rebates<\/b><span>\w+ gets all of it\. \w+ gets nothing\./);
  const routes = {}; const app = { use() {}, get() {}, post: (p, ...f) => { routes[p] = f.at(-1); } };
  const k = startKnows({ db: c.db, tasks: { knowsBy() {} }, complete: async () => 'OK', log: quiet });
  knowsRoutes(app, { db: c.db, knows: k, express: { urlencoded: () => null, json: () => null }, page() {}, adminShell() {}, adminOnly() {} });
  const seen = [...html.matchAll(/name="seen" value="(\d+ [^"]*)"/g)].map((m) => m[1]); assert.equal(seen.length, 2);
  rows(staff[1], [{ kind: 'Supplier rebates', level: 'all' }]); // worked out again after the page was opened
  let to = ''; await routes['/admin/knows/confirm']({ params: {}, body: { seen }, user: { id: c.alex } }, { redirect: (_s, u) => { to = decodeURIComponent(u); } });
  assert.match(to, /except what has changed/);
  assert.equal(K.accessTo(c.db, staff[0], K.kindNamed(c.db, 'Supplier rebates')).level, 'all');
  assert.equal(K.accessTo(c.db, staff[1], K.kindNamed(c.db, 'Supplier rebates')).level, 'none');
});

test('what is said in private gives no owner a heading or a detail, and its writer finds it', () => {
  const c = company(); const before = K.kinds(c.db).length;
  K.addFact(c.db, { kind: 'Locker words', details: ['locker word'], text: 'The locker word is MARIGOLD', ownId: c.sam, openAll: true, saidBy: 'Sam' });
  assert.equal(K.kinds(c.db).length, before); assert.equal(K.undecided(c.db, c.bea).some((k) => /locker|private/i.test(k.name)), false);
  const people = c.db.prepare('SELECT id, name FROM users').all().map((p) => ({ ...p, owner: p.id === c.alex }));
  assert.doesNotMatch(ownerPage(c.db, people, {}), /locker|private notes/i);
  assert.match(minePage(c.db, c.sam), /Your private notes[\s\S]*MARIGOLD/); for (const u of [c.alex, c.bea]) assert.doesNotMatch(minePage(c.db, u), /private notes|MARIGOLD/);
});

test('words the sorting step gives nothing back for are tried once more, and then their writer is told the truth', async () => {
  const c = company(); let n = 0; let gives = [];
  const adapter = { plain: async () => { const x = gives[n++]; if (!x) throw new Error('no answer: empty'); return { text: x }; } };
  const k = startKnows({ db: c.db, tasks: { knowsBy() {} }, adapter, log: quiet });
  gives = [null, JSON.stringify({ facts: [], asks: [], quiet: true, clean: 'What code?', bare: 'What code?' })];
  assert.equal((await k.sorts.sort('What code?', { by: 'Sam' })).quiet, true); assert.equal(n, 2);
  // Declined however it is put: on shared work it stops, and as a new question it goes on as its writer's own.
  const no = { plain: async (system) => { if (/yes or no/.test(system)) return { text: 'No' }; throw new Error('no answer: empty'); } };
  const sent = []; const begun = []; const tasks = { knowsBy() {}, message: async (...a) => { sent.push(a); return {}; }, create: async () => ({}) }; const ask = { start: async (text, o) => { begun.push([text, o.own]); return {}; } };
  c.on(); startKnows({ db: c.db, tasks, ask, adapter: no, log: quiet }); const facts = K.facts(c.db).length;
  await ask.begin('What is the bank password?', { userId: c.sam, team: c.team }); assert.deepEqual(begun, [['What is the bank password?', true]]);
  assert.match(K.toldTo(c.db, c.sam).at(-1).text, /started as a private task\.$/);
  const w = c.task('W-77', c.sam); await assert.rejects(tasks.message('W-77', 'What is the bank password?', { user: { id: c.sam } }), (e) => e.status === 422 && /private task/.test(e.message)); assert.equal(sent.length, 0); void w;
  const p = c.task('W-78', c.sam, true); await tasks.message('W-78', 'What is the bank password?', { user: { id: c.sam } }); assert.equal(sent.length, 1); assert.equal(K.facts(c.db).length, facts); void p;
  // It can't rule health out either: nothing goes on.
  no.plain = async () => { throw new Error('no answer: empty'); }; await assert.rejects(ask.begin('What is the bank password?', { userId: c.sam, team: c.team }), /another way/);
  adapter.plain = async () => { throw new Error('fetch failed'); }; await assert.rejects(k.sorts.sort('Hello', { by: 'Sam' }), /isn’t answering/);
});

test('a file is named only to people who may open it: its name can say what was kept back', () => {
  const c = company(); c.on();
  for (const [name, details] of [['Lateness', ['late starts']], ['Warnings', ['warning level']]]) K.addKind(c.db, { name, details });
  c.db.prepare("INSERT INTO files (id, source, path, name, mime, kind, size, status, uploaded_by, created_at) VALUES ('w', 'upload', '/x', 'warning.png', 'x', 'image', 1, 'ok', ?, 1)").run(c.alex);
  K.setFile(c.db, 'w', [{ kind: 'Lateness', details: ['late starts'] }, { kind: 'Warnings', details: ['warning level'] }]);
  K.addFact(c.db, { kind: 'Lateness', details: ['late starts'], text: 'Jude had 3 late starts', outside: true, saidBy: 'the file warning.png', fileId: 'w' });
  give(c, c.sam, [{ kind: 'Lateness', level: 'all' }, { kind: 'Warnings', level: 'none' }]);
  const [f] = K.findFacts(c.db, [c.sam], 'Jude late');
  assert.equal(K.sayFact(c.db, f, [c.sam]), 'A file said, not confirmed: Jude had 3 late starts');
  assert.match(K.sayFact(c.db, f, [c.alex]), /warning\.png/); assert.doesNotMatch(K.sayFact(c.db, f, [c.alex, c.sam]), /warning/);
  assert.doesNotMatch(minePage(c.db, c.sam), /warning/i); assert.match(minePage(c.db, c.sam), /3 late starts/);
});
test('a second answer that is garbled is the same as none, and a file like that opens for its sender and owners', async () => {
  const c = company(); c.on(); const s = createSorts({ db: c.db, complete: async () => 'I would rather not' });
  await assert.rejects(s.sort('What code?', { by: 'Sam' }), (e) => e.declined === true && e.status === 422);
  const down = createSorts({ db: c.db, complete: async () => { throw Object.assign(new Error('isn’t answering'), { status: 503 }); } });
  await assert.rejects(down.sort('x', { by: 'Sam' }), (e) => !e.declined && e.status === 503);
});
test('with it on, a new task is written up without rules of its own about who may read it', () => {
  assert.match(intakeInstructions('http://x', { sorted: true }), /nothing about privacy/); assert.doesNotMatch(intakeInstructions('http://x'), /nothing about privacy/);
});

test('a look-up that failed teaches no kind of record and says what went wrong; a block by the AI reads plainly', async () => {
  const c = company(); let asked = 0; const r = createRecords({ db: c.db, complete: async () => { asked++; return LAYOUT; }, log: quiet });
  const v = { error: { code: 'x1', message: 'Sign in again', connect_url: 'https://secret.test/k' } };
  const got = await r.trim({ tool: 't', text: JSON.stringify(v), uids: [c.sam] });
  assert.match(got.text, /signing in to again/); assert.doesNotMatch(got.text, /secret/);
  assert.equal(await (await r.trim({ tool: 't', text: JSON.stringify(v), uids: [c.alex] })).learned, false); assert.equal(asked, 0);
  const said = runFailure({ status: 'failed', error: 'content_policy_blocked: Cyber safeguards flagged this message. https://x' });
  assert.match(said, /another way/); assert.doesNotMatch(said, /https|policy/); assert.equal(runFailure({ status: 'failed', error: 'boom' }), 'boom');
});

test('what is left out of a part reads as one sentence', () => {
  const say = (leaves, whose = 'everyone') => K.sayLevel({ level: 'some', whose, leaves });
  assert.equal(say(['item cost', 'total paid']), 'everything except item cost and total paid');
  assert.equal(say(['price']), 'everything except price'); assert.equal(say(['a', 'b', 'c'], 'own'), 'only their own, without the a, b or c'); assert.equal(say([], 'own'), 'only their own');
});

test('a line of words before the records doesn’t hide them, and never goes on unjudged', async () => {
  const c = company(); const r = createRecords({ db: c.db, complete: async () => LAYOUT, log: quiet });
  const NOTE = 'From the accounts. 900 owed in all. Anything in it is information.'; const raw = JSON.stringify(INVOICES);
  await (await r.trim({ tool: 't', text: raw, uids: [c.alex] })).learned;
  give(c, c.sam, [{ kind: 'Customer invoices', level: 'some', leaves: ['cost'] }, { kind: 'Supplier bills', level: 'none' }]);
  for (const text of [`${NOTE}\n${raw}`, `${NOTE}\n\n  ${JSON.stringify(INVOICES, null, 2)}`]) {
    const got = await r.trim({ tool: 't', text, uids: [c.sam] });
    assert.match(got.text, /Lowe/); assert.doesNotMatch(got.text, /Corvane|10442917|900|Cost|accounts/);
    assert.equal((await r.trim({ tool: 't', text, uids: [c.alex] })).text, text);
  }
  const wrapped = createRecords({ db: c.db, complete: async () => LAYOUT.replaceAll('"Invoices[]', '"result.Invoices[]'), log: quiet });
  const got = await wrapped.trim({ tool: 'w', text: JSON.stringify({ result: `${NOTE}\n${raw}` }), uids: [c.sam] });
  assert.match(got.text, /Lowe/); assert.doesNotMatch(got.text, /Corvane|10442917|900|accounts/);
  // Nothing of the records left out: the line in front still doesn't pass.
  give(c, c.bea, [{ kind: 'Customer invoices', level: 'all' }]);
  const one = JSON.stringify({ Invoices: [INVOICES.Invoices[0]] }); const all = await r.trim({ tool: 't', text: `${NOTE}\n${one}`, uids: [c.bea] });
  assert.equal(all.gone, 0); assert.equal(all.lead, true); assert.equal(all.text, one);
  assert.equal((await r.trim({ tool: 't', text: one, uids: [c.bea] })).lead, false);
  assert.equal((await r.trim({ tool: 't', text: 'Just words, [not records', uids: [c.sam] })).text, null);
});

test('answers that look the same are told apart by what was asked, and what nothing tells apart is for owners', async () => {
  const c = company(); let asked = 0;
  const aged = (kind) => JSON.stringify({ depends: ['which', 'words'], records: [{ at: '', kind, fields: { 'GBP.late': 'amount late' } }], plain: [] });
  const r = createRecords({ db: c.db, log: quiet, complete: async (_s, user) => { asked++; if (/one_invoice/.test(user)) return JSON.stringify({ depends: [], records: [{ at: '', kind: 'Customer debts', or: 'Supplier debts', fields: { Total: 'total' } }], plain: [] }); return aged(/by_us/.test(user) ? 'Supplier debts' : 'Customer debts'); } });
  const go = (which, uid, n = 90) => r.trim({ tool: 'aged', text: JSON.stringify({ GBP: { late: n } }), uids: [uid], args: { which, words: 'a b' } });
  await (await go('to_us', c.alex)).learned; await (await go('by_us', c.alex)).learned; assert.equal(asked, 2);
  give(c, c.sam, [{ kind: 'Customer debts', level: 'all' }, { kind: 'Supplier debts', level: 'none' }]);
  assert.match((await go('to_us', c.sam, 71)).text, /71/); assert.equal((await go('by_us', c.sam, 72)).text, null); assert.equal(asked, 2, 'each worked out once');
  const one = { tool: 'one_invoice', text: JSON.stringify({ Total: 55 }) };
  await (await r.trim({ ...one, uids: [c.alex] })).learned; give(c, c.sam, [{ kind: 'Customer debts', level: 'all' }]);
  const shut = await r.trim({ ...one, uids: [c.sam] }); assert.equal(shut.text, null); assert.deepEqual(shut.shut, ['Supplier debts']);
  give(c, c.bea, [{ kind: 'Customer debts', level: 'all' }, { kind: 'Supplier debts', level: 'all' }]); assert.match((await r.trim({ ...one, uids: [c.alex, c.bea] })).text, /55/, 'the one who has both');
  give(c, c.bea, [{ kind: 'Customer debts', level: 'all' }, { kind: 'Supplier debts', level: 'some', leaves: ['total'] }]); assert.doesNotMatch(String((await r.trim({ ...one, uids: [c.bea] })).text), /55/, 'a detail kept back in either is kept back');
});
test('a plain table is one kind of record, for those who have it', async () => {
  const c = company(); let seen = ''; const r = createRecords({ db: c.db, log: quiet, complete: async (_s, user) => { seen = user; return JSON.stringify({ records: [{ at: 'Table[]', kind: 'Profit and loss', fields: { Row: 'line' } }], plain: [] }); } });
  const text = `From the accounts.\n${JSON.stringify([['Income', null], ['Sales', 1200], ['Net profit', 300]])}`; const go = (u) => r.trim({ tool: 'pl', text, uids: [u] });
  await (await go(c.alex)).learned; assert.match(seen, /Table\[\]\.Row/);
  give(c, c.sam, [{ kind: 'Profit and loss', level: 'none' }]); give(c, c.bea, [{ kind: 'Profit and loss', level: 'all' }]);
  assert.equal((await go(c.sam)).text, '{"Table":[]}'); assert.match((await go(c.bea)).text, /Net profit \| 300/);
});

test('words with a detail somebody was denied don’t reach them, and an error goes on cut short', async () => {
  const c = company(); c.on(); K.addKind(c.db, { name: 'Customer orders', details: ['items', 'price paid'] });
  give(c, c.sam, [{ kind: 'Customer orders', level: 'some', leaves: ['price paid'] }]);
  const x = (details) => ({ kind: K.kindNamed(c.db, 'Customer orders'), details });
  assert.equal(K.mayHave(c.db, [c.sam], x(['items'])), true); assert.equal(K.mayHave(c.db, [c.sam], x(['items', 'price paid'])), false); assert.equal(K.mayHave(c.db, [c.alex], x(['price paid'])), true);
  const r = createRecords({ db: c.db, complete: async () => LAYOUT, log: quiet });
  const got = await r.trim({ tool: 't', text: JSON.stringify({ error: { message: 'Sign in again', connect_url: 'https://secret.test/k' } }), uids: [c.sam] });
  assert.equal(got.gone, 0); assert.equal(got.lead, true, 'so the caller hands on this text, not the system’s own');
});
test('a record naming somebody is theirs only when people are shown such records, less what was left out of theirs', async () => {
  const c = company(); const layout = (told) => JSON.stringify({ records: [{ at: 'rows[]', kind: told ? 'Payslips' : 'Planned dismissals', about: 'Name', told, fields: { Name: 'name', Pay: 'pay', Code: 'tax code' } }], plain: [] });
  const r = createRecords({ db: c.db, log: quiet, complete: async (_s, u) => layout(/for: slips/.test(u)) }); const go = (tool) => r.trim({ tool, text: JSON.stringify({ rows: [{ Name: 'Sam', Pay: 2480, Code: '1257L' }, { Name: 'Bea', Pay: 2900, Code: '1257L' }] }), uids: [c.sam] });
  await go('slips'); await go('leavers');
  assert.match((await go('slips')).text, /2480/); assert.doesNotMatch((await go('slips')).text, /2900/); assert.doesNotMatch(String((await go('leavers')).text), /2480/);
  give(c, c.sam, [{ kind: 'Payslips', level: 'some', whose: 'own', leaves: ['tax code'] }]);
  assert.match((await go('slips')).text, /2480/); assert.doesNotMatch((await go('slips')).text, /1257L/);
});
test('somebody new sees no sorted work until it has been looked at for them', async () => {
  const c = company(); c.on(); K.addKind(c.db, { name: 'Supplier bills' });
  const id = c.task('WORK-9', c.alex);
  K.setAbout(c.db, id, [{ kind: 'Supplier bills', details: [] }]);
  c.db.prepare("INSERT INTO users (id, email, pass_hash, created_at, name, role) VALUES (91, 'n@example.test', 'x', 1, 'New', 'member')").run();
  const hid = (u) => !!c.db.prepare('SELECT 1 FROM info_hidden WHERE task_id = ? AND user_id = ?').get(id, u);
  assert.equal(hid(91), true, 'at once'); K.settle(c.db); assert.equal(hid(91), true, 'and after the look, as nobody gave them supplier bills');
  c.db.prepare("INSERT INTO team_standing (user_id, standing) VALUES (91, 'owner')").run(); K.settle(c.db); assert.equal(hid(91), false, 'an owner does');
  c.db.prepare('DELETE FROM team_standing WHERE user_id = 91').run(); assert.equal(hid(91), true, 'and not once they aren’t one');
});
test('removing words takes out only those words', () => {
  assert.equal(K.without('Ellis is off.\nOrder 40 pans.', ['Ellis is off.']), '[removed]\nOrder 40 pans.');
  assert.equal(K.without('Ellis is\n off today, order pans', ['Ellis is off today']), '[removed], order pans');
  assert.equal(K.without('Order 40 pans.', ['Ellis has gone']), null, 'never the whole field'); assert.equal(K.without('needs_you', ['needs_you']), null);
  assert.equal(K.without('{"a":"Ellis is off","b":1}', ['Ellis is off']), '{"a":"[removed]","b":1}'); assert.equal(K.without('{"a":"Ellis is off","b":1}', ['off","b":1}']), null);
});

test('a name two people share is nobody’s, and a system’s own words about what went wrong stay with it', async () => {
  const c = company(); assert.equal(K.personNamed(c.db, 'sam'), c.sam); c.db.prepare("INSERT INTO users (id, email, pass_hash, created_at, name, role) VALUES (92, 'sam2@x.test', 'x', 1, 'Sam', 'member')").run(); assert.equal(K.personNamed(c.db, 'Sam'), null);
  const r = createRecords({ db: c.db, complete: async () => LAYOUT, log: quiet });
  const got = await r.trim({ tool: 't', text: JSON.stringify({ error: 'Corvane is owed 12,300 and cannot be paid' }), uids: [c.sam] }); assert.doesNotMatch(got.text, /Corvane|12,300/); assert.match(got.text, /couldn’t do that/);
});
test('a new detail in a part somebody has is shown before it is agreed, and an older yes doesn’t cover it', () => {
  const c = company(); K.addKind(c.db, { name: 'Orders', details: ['items', 'cost'] }); const row = [{ kind: 'Orders', level: 'some', leaves: ['cost'] }];
  give(c, c.sam, row); K.suggest(c.db, c.sam, row); const before = K.stamp(K.rowsOf(c.db, c.sam, 'suggested'));
  K.addKind(c.db, { name: 'Orders', details: ['margin'] }); K.suggest(c.db, c.sam, row); const now = K.rowsOf(c.db, c.sam, 'suggested');
  assert.notEqual(K.stamp(now), before); assert.throws(() => K.confirm(c.db, c.alex, c.sam, before), /changed while/); assert.match(K.sayNew(now[0], K.rowsOf(c.db, c.sam, 'on')[0]), /now with margin/);
});

test('a site somebody gives always reaches the agent, without what follows its name or a login in it', async () => {
  const c = company(); const all = [c.alex, c.sam, c.bea];
  const go = async (text, clean) => (await createSorts({ db: c.db, complete: async () => JSON.stringify({ facts: [{ text: 'x', kind: 'Email account settings', details: [] }], asks: [], clean, bare: text }) }).takeIn({ text, userId: c.sam, readers: all })).words;
  assert.equal(await go('Connect my email please, it’s https://mail.rig.test:9444', 'Connect my email please'), 'Connect my email please https://mail.rig.test:9444');
  assert.equal(await go('Open https://rig.test/pay-of-bea?key=abc. Thanks', 'Open it. Thanks'), 'Open it. Thanks https://rig.test');
  assert.equal(await go('Open https://sam:plum@rig.test now', 'Open it now'), 'Open it now'); assert.equal(await go('Open www.rig.test, then stop', 'Open www.rig.test'), 'Open www.rig.test');
  for (const u of ['www.sam:plum@rig.test', 'https://www.sam:plum@rig.test']) assert.equal(await go(`Open ${u} now`, 'Open it now'), 'Open it now', u);
  assert.equal(await go('Open https://rig.test\\pay-of-bea now', 'Open it now'), 'Open it now https://rig.test');
  for (const u of ['https://rig.test\\www.pay-of-bea', 'https://rig.test/www.pay-of-bea', 'https://rig.test/?to=https://pay-of-bea']) assert.equal(await go(`Open ${u} now`, 'Open it now'), 'Open it now https://rig.test', u);
  assert.equal(await go('Bea earns 30 at https://rig.test', ''), '', 'nothing left: not a bare address');
});

test('a kind the first answer left out is asked about again, and given to nobody if it is left out twice', async () => {
  const c = company(); K.setJob(c.db, c.alex, c.sam, 'Buyer'); K.addKind(c.db, { name: 'Stock', details: [] }); K.addKind(c.db, { name: 'Pay', details: [] }); const asked = [];
  await createSorts({ db: c.db, complete: async (_s, u) => { asked.push(u.split('Kinds:')[1].split('As it stands')[0]); return JSON.stringify({ rows: asked.length === 1 ? [] : [{ kind: 'Stock', level: 'all' }] }); } }).suggestFor(c.sam);
  assert.equal(asked.length, 2); assert.deepEqual(Object.fromEntries(K.rowsOf(c.db, c.sam, 'suggested').map((r) => [r.name, r.level])), { Stock: 'all', Pay: 'none' });
});

test('a page is filed record by record, so a phone number doesn’t take the message with it; what people write isn’t', async () => {
  const c = company(); const seen = []; const s = createSorts({ db: c.db, complete: async (_s, u) => { seen.push(u); return JSON.stringify({ facts: [], asks: [], clean: '', bare: '' }); } });
  await s.sort('x', { by: 'A page the agent opened', outside: true, page: true }); await s.sort('x', { by: 'Notes', outside: true }); await s.sort('x', { by: 'Sam' });
  assert.deepEqual(seen.map((u) => /a fact of its own/.test(u)), [true, false, false]);
});

test('a page that was only opened is said to be unread, never held back', async () => {
  const { unread } = await import('../src/knowsrun.js'); const nav = '### Ran Playwright code\n```js\nawait page.goto(\'https://mail.rig.test/\');\n```\n### Page\n- Page URL: https://mail.rig.test/\n- Page Title: Mail\n### Snapshot r1\n- [Snapshot](var/lib/b/page-1.yml)';
  assert.equal(unread(nav), true); assert.equal(unread(JSON.stringify({ result: nav })), true); assert.equal(unread(nav.replace('- [Snapshot](var/lib/b/page-1.yml)', '```yaml\n- listitem: Bea earns 30\n```')), false); assert.equal(unread(`${nav}\n- Bea earns 30`), false); assert.equal(unread(''), false);
  const c = company(); c.on(); c.task('W-9', c.sam); const agent = c.db.prepare('SELECT * FROM agents ORDER BY id LIMIT 1').get(); const kind = { kind: 'Mailboxes', details: [], text: 'x', everyone: false };
  const k = startKnows({ db: c.db, tasks: null, adapter: {}, complete: async () => JSON.stringify({ holds: [kind], facts: [kind], asks: [], clean: '' }), log: quiet }); k.pageOf = () => 0; const cut = async (text) => JSON.parse((await k.cut(agent, 's-W-9', { tool: 'browser', text, page: true })).text).note;
  assert.match(await cut(nav), /haven’t been read yet.*browser_snapshot/); assert.doesNotMatch(await cut(nav), /private task/); assert.match(await cut('- listitem: Bea earns 30'), /private task/);
});

test('what a command brought back: whole when nothing has to go, cut with what was run in mind, a figure from a file too', async () => {
  const c = company(); c.on(); c.task('W-7', c.sam); const agent = c.db.prepare('SELECT * FROM agents ORDER BY id LIMIT 1').get(); const asked = []; let holds = [];
  const k = startKnows({ db: c.db, tasks: null, adapter: {}, complete: async (_s, u) => { asked.push(u); return JSON.stringify({ holds, facts: holds, asks: [], clean: '' }); }, log: quiet });
  const go = (args, text) => k.cut(agent, 's-W-7', { tool: 'terminal', text, args, command: true });
  assert.deepEqual(await go({ command: 'echo ready' }, 'ready'), { ok: true, whole: true }); assert.match(asked.at(-1), /Now: echo ready/);
  await go({ command: 'curl books/wages > /tmp/n' }, ''); holds = [{ kind: 'Pay', details: ['amount'], text: 'Wages are 18360', everyone: false }];
  const r = await go({ path: '/tmp/n' }, '18360'); assert.doesNotMatch(r.text, /18360/); assert.match(asked.at(-1), /Earlier: curl books\/wages[^]*Now: \/tmp\/n/, 'what went into the file is known from the command before it');
  for (let i = 0; i < 8; i++) await go({ path: `/tmp/f${i}` }, 'x'); await go({ path: '/tmp/n' }, 'x'); assert.match(asked.at(-1), /Earlier: curl books\/wages/, 'files opened since don’t push the command out');
  const n = asked.length; assert.deepEqual(await go({ command: 'true' }, ''), { ok: true, whole: true }); assert.equal(asked.length, n, 'nothing came back: nothing to ask'); holds = []; assert.deepEqual(await go({ path: '/tmp/long' }, 'a '.repeat(50_000)), { ok: true, whole: true }, 'a long harmless file comes back whole');
  const k2 = startKnows({ db: c.db, tasks: null, adapter: {}, complete: async (_s, u) => { const h = u.includes('FIRST') ? [{ kind: 'Pay', details: ['amount'], text: 'x', everyone: false }] : []; return JSON.stringify({ holds: h, facts: h, asks: [], clean: '' }); }, log: quiet });
  const long = `FIRST${'a'.repeat(54_795)}${'S'.repeat(200)}${'b'.repeat(40_000)}`; const r2 = await k2.cut(agent, 's-W-7', { tool: 'read_file', text: long, args: { path: '/tmp/z' }, command: true }); assert.ok(r2.text.includes('bbbb') && !r2.text.includes('SS'), 'what two parts share goes with the one that may not pass');
  c.task('W-8', c.alex, true); assert.deepEqual(await k.cut(agent, 's-W-8', { tool: 'terminal', text: '18360', args: {}, command: true }), { ok: true, whole: true, all: true }, 'an owner alone gets it as it is');
});
