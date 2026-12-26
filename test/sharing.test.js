import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addPerson, setOwner } from '../src/auth.js';
import { ensureTag } from '../src/db.js';
import { addAgent, agentById, agentCanSee, mainAgent, saveAgentAccess } from '../src/people.js';
import { forStaff, GROUP } from '../src/strategy.js';
import * as T from '../src/teams.js';
import * as U from '../src/teamuse.js';
import { setup } from './helpers.js';

const PW = 'correct horse battery staple';
async function company(t, shape = 'departments') {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const { db, tasks } = ctx;
  await setOwner(db, 'owner@example.test', PW);
  const make = (n) => ensureTag(db, n, 'brand').brand_id;
  T.startTeams(db, shape, make, 1);
  const pay = make('Pay');
  T.saveTeam(db, pay, { entry: 'closed' }, 1);
  const team = Object.fromEntries(T.allTeams(db).map((x) => [x.name, x.brand_id]));
  const who = { owner: 1 };
  const add = async (k, teams = []) => {
    who[k] = Number(await addPerson(db, { email: `${k}@example.test`, name: k, role: 'member', password: PW }));
    for (const x of teams) T.setPeople(db, team[x], [...T.peopleIn(db, team[x]), who[k]], 1);
  };
  const task = async (name, by, isPrivate = false) => {
    const row = db.prepare('SELECT * FROM tasks WHERE ref = ?').get((await tasks.create({ brand: name, title: 'Work', brief: 'b', start: false, owner: String(who[by]), isPrivate })).ref);
    db.prepare('UPDATE tasks SET session_id = ? WHERE id = ?').run(`s-${row.ref}`, row.id);
    return { ...row, sid: `s-${row.ref}` };
  };
  return { ...ctx, team, who, add, task, make };
}

test('sharing is the default: every team\'s work can use the open teams\', and closed stays closed', async (t) => {
  const { db, team, who, add, task } = await company(t);
  await add('sales', ['Sales']);
  await add('payroll', ['Pay']);
  const [ops, pay, inSales, inPay] = [await task('Operations', 'owner'), await task('Pay', 'payroll'), await task('Sales', 'sales'), await task('Pay', 'payroll')];
  assert.ok(T.runSees(db, who.sales, inSales.id, ops.id), 'Sales work reads what Operations did');
  assert.ok(T.runSees(db, who.payroll, inPay.id, ops.id), 'and so does closed work');
  assert.equal(T.runSees(db, who.sales, inSales.id, pay.id), false);
  const secret = await task('Operations', 'owner', true);
  assert.equal(T.runSees(db, who.sales, inSales.id, secret.id), false, 'private is private in an open team');
  // Someone from outside reads nothing but their own team, and neither does work they can read.
  await add('books', ['Pay']);
  T.setStanding(db, who.books, 'outside', 1);
  assert.equal(T.personSees(db, who.books, ops.id), false);
  assert.equal(T.runSees(db, who.payroll, inPay.id, ops.id), false, 'they would read it over a colleague\'s shoulder');
  assert.equal(T.team(db, team.Sales).entry, 'open');
});

test('a workspace the assistant makes is closed until a person opens it', async (t) => {
  const { db, make } = await company(t);
  assert.ok(T.sharesByDefault(db));
  const made = make('HR and pay');
  assert.equal(T.team(db, made).entry, 'closed');
  assert.ok(!T.openTeams(db).includes(made));
});

test('a team with its own assistant still has what the company shares, to read', async (t) => {
  const { db, team, add, task } = await company(t);
  await add('payroll', ['Pay']);
  const a = agentById(db, addAgent(db, { name: 'Pay assistant' }).id);
  saveAgentAccess(db, a.id, { limited: true, workspaces: [team.Pay] });
  const own = agentById(db, a.id);
  const [open, secret, pay] = [await task('Company-wide', 'owner'), await task('Company-wide', 'owner', true), await task('Pay', 'payroll')];
  assert.deepEqual([open, secret, pay].map((x) => agentCanSee(db, own, x)), [true, false, true]);
  assert.equal(agentCanSee(db, own, open, { own: true }), false, 'to read, not to change');
  T.setSharing(db, false, 1);
  assert.equal(agentCanSee(db, own, open), false);
});

test('memory: kept by place, recalled from every place the work\'s readers share, forgotten when made private', async (t) => {
  const { db, team, who, add, task } = await company(t);
  await add('sales', ['Sales']);
  await add('payroll', ['Pay']);
  const main = mainAgent(db);
  const s = (n) => T.scopeOf(team[n]);
  const [x, pay, own] = [await task('Sales', 'sales'), await task('Pay', 'payroll'), await task('Sales', 'sales', true)];
  const m = U.memoryFor(db, main, x.sid);
  assert.equal(m.keep, s('Sales'));
  assert.ok(['Company-wide', 'Sales', 'Finance', 'Operations'].every((n) => m.read.includes(s(n))));
  assert.ok(!m.read.includes(s('Pay')) && !m.read.some((r) => r.startsWith('private-')));
  assert.ok(U.memoryFor(db, main, pay.sid).read.includes(s('Company-wide')));
  assert.deepEqual([U.memoryFor(db, main, own.sid).keep, U.memoryFor(db, main, own.sid).read.includes(T.ownScope(who.sales))], [T.ownScope(who.sales), true]);
  assert.deepEqual(U.memoryFor(db, main, 'not-ours'), { on: true, keep: null, read: [], forget: [], file: [], facts: [] });
  T.setPrivate(db, x.id, true, who.sales);
  assert.deepEqual(U.memoryFor(db, main, pay.sid).forget, [], 'nothing was said in it yet');
  T.setPrivate(db, x.id, false, who.sales);
  db.prepare("INSERT INTO task_runs (task_id, run_id, kind, status, created_at) VALUES (?, 'r1', 'start', 'completed', 1)").run(x.id);
  T.setPrivate(db, x.id, true, who.sales);
  assert.deepEqual(U.memoryFor(db, main, pay.sid).forget, [x.sid], 'asked for before anything is recalled');
  const other = agentById(db, addAgent(db, { name: 'Another' }).id);
  U.forgotten(db, other, [x.sid]);
  assert.equal(U.memoryFor(db, main, pay.sid).forget.length, 1, 'only the agent that did it says so');
  U.forgotten(db, main, [x.sid]);
  assert.deepEqual(U.memoryFor(db, main, pay.sid).forget, []);
  // A private task a colleague follows: neither the team's memory nor its person's.
  db.prepare('INSERT INTO task_watchers (task_id, user_id, created_at) VALUES (?, ?, 1)').run(own.id, who.payroll);
  assert.equal(U.memoryFor(db, main, own.sid).keep, `task-${own.id}`);
  assert.equal(T.memoryPlace(db, who.sales, own.id).id, `task-${own.id}`);
});

test('memory: what a conversation opens with is whose places it may recall from, its own first', async (t) => {
  const { db, team, who, add, task } = await company(t);
  await add('sales', ['Sales']);
  await add('payroll', ['Pay']);
  const main = mainAgent(db);
  const s = (n) => T.scopeOf(team[n]);
  const [x, pay, own] = [await task('Sales', 'sales'), await task('Pay', 'payroll'), await task('Sales', 'sales', true)];
  const facts = (k) => U.memoryFor(db, main, k.sid ?? k).facts;
  const ids = (k) => facts(k).map((f) => f.id);
  U.noteWriter(x.sid, T.memoryPlace(db, who.sales, x.id));
  U.noteWriter(own.sid, { id: String(who.sales), name: 'sales', is_bot: false });
  U.noteWriter('not-ours', { id: String(who.sales), name: 'sales', is_bot: false });
  assert.deepEqual(facts(x)[0], { id: s('Sales'), name: 'Sales', card: false }, 'its own memory first; a workspace has no profile here');
  assert.ok(['Company-wide', 'Sales', 'Finance', 'Operations'].every((n) => ids(x).includes(s(n))));
  assert.ok(!ids(x).includes(s('Pay')), 'never a closed workspace its readers are not in');
  assert.ok(!JSON.stringify(facts(x)).includes('Pay'), 'nor its name');
  assert.ok(!facts(x).some((f) => f.card) && !ids(x).includes(String(who.payroll)));
  assert.deepEqual(facts(own)[0], { id: String(who.sales), name: 'sales', card: true });
  assert.ok(ids(pay).includes(s('Pay')) && !ids(pay).includes(String(who.sales)), 'nobody noted as its writer: places only');
  assert.deepEqual(facts('not-ours'), [], 'a conversation TechTeamUp has no work for');
  // A private task a colleague follows opens with neither of their own memories' profile.
  db.prepare('INSERT INTO task_watchers (task_id, user_id, created_at) VALUES (?, ?, 1)').run(own.id, who.payroll);
  U.noteWriter(own.sid, T.memoryPlace(db, who.sales, own.id));
  assert.ok(!facts(own).some((f) => f.card) && facts(own)[0].id === `task-${own.id}`);
  // Sharing off: this turn's own memory alone. A turn the app wrote has none.
  T.setSharing(db, false, 1);
  assert.deepEqual(ids(x), [s('Sales')]);
  U.noteWriter(x.sid, { id: 'bot:techteamup', name: 'TechTeamUp', is_bot: true });
  assert.deepEqual(facts(x), []);
});

test('memory from before: put in its place a few at a time, and a moved task is forgotten where it was', async (t) => {
  const { db, team, who, add, task } = await company(t);
  await add('sales', ['Sales']);
  const main = mainAgent(db);
  const [x, own] = [await task('Sales', 'sales'), await task('Sales', 'sales', true)];
  for (const [i, k] of [x, own].entries()) {
    db.prepare("INSERT INTO task_runs (task_id, run_id, kind, status, created_at) VALUES (?, ?, 'start', 'completed', 1)").run(k.id, `r${i}`);
    db.prepare('INSERT OR REPLACE INTO agent_sessions (session_id, agent_id, since) VALUES (?, ?, 1)').run(k.sid, main.id);
  }
  const m = () => U.memoryFor(db, main, x.sid);
  assert.deepEqual(m().file.map((f) => [f.session, f.keep]).sort(), [[x.sid, T.scopeOf(team.Sales)], [own.sid, T.ownScope(who.sales)]].sort());
  U.filed(db, main, [x.sid, own.sid]);
  assert.deepEqual(m().file, []);
  db.prepare('UPDATE tasks SET brand_id = ? WHERE id = ?').run(team.Pay, x.id);
  assert.deepEqual(m().forget, [x.sid]);
  T.setSharing(db, false, 1);
  assert.deepEqual(m(), { on: false, apart: true, forget: [x.sid], facts: [] }, 'sharing off: memory works as it did, but what must go still goes');
});

test('what the assistant learns: in its own skills when everyone it works for may know it', async (t) => {
  const { db, team, who, add, task } = await company(t);
  await add('sales', ['Sales']);
  await add('payroll', ['Pay']);
  const main = mainAgent(db);
  const [x, own, pay] = [await task('Sales', 'sales'), await task('Sales', 'sales', true), await task('Pay', 'payroll')];
  const learn = (a, k) => U.mayLearn(db, a, k.sid ?? k);
  assert.equal(learn(main, x).ok, true, 'open work');
  assert.match(learn(main, own).why, /private/);
  assert.match(learn(main, pay).why, /team_skill_save/, 'closed, on the shared assistant');
  assert.equal(learn(main, 'unknown').ok, false);
  assert.throws(() => U.saveSkill(db, { uid: who.sales, at: x.id, agent: main }, { name: 'n', about: 'a', body: 'b' }), /your own skills/);
  assert.equal(U.saveSkill(db, { uid: who.payroll, at: pay.id, agent: main }, { name: 'n', about: 'a', body: 'b' }).saved, 'new');
  const a = agentById(db, addAgent(db, { name: 'Pay assistant' }).id);
  saveAgentAccess(db, a.id, { limited: true, workspaces: [team.Pay] });
  db.prepare('INSERT OR REPLACE INTO agent_sessions (session_id, agent_id, since) VALUES (?, ?, 9e15)').run(pay.sid, a.id);
  assert.equal(learn(agentById(db, a.id), pay).ok, true, 'closed, with its own assistant');
  await add('client', ['Pay']);
  T.setStanding(db, who.client, 'outside', 1);
  assert.equal(learn(main, x).ok, false, 'someone from outside would read the skill');
  T.setSharing(db, false, 1);
  assert.match(learn(agentById(db, a.id), pay).why, /team_skill_save/, 'sharing off: as it was');
});

test('the company\'s values and rules reach staff\'s work; its direction does not', () => {
  const list = [{ brand_id: GROUP, values: 'v', rules: 'r', vision: 'x', goals: [1] }, { brand_id: 5, values: 'w' }, { brand_id: 6, values: 'no' }];
  const got = forStaff(list, new Set([5]), { company: true });
  assert.deepEqual(got.map((s) => [s.brand_id, s.vision, s.goals.length]), [[GROUP, '', 0], [5, '', 0]]);
  assert.deepEqual(forStaff(list, new Set([5])).map((s) => s.brand_id), [5]);
});

test('every starting shape has a company-wide team, and clients stay apart from each other', async (t) => {
  const { db, team } = await company(t, 'clients');
  assert.equal(T.team(db, team['Company-wide']).entry, 'open');
  assert.equal(T.team(db, team['First client']).entry, 'closed');
  assert.ok(!T.teamReach(db, team['First client']).has(team['Second client']));
  assert.ok(T.teamReach(db, team['First client']).has(team['Company-wide']));
});

// An install where teams were on before sharing was the default: one shared workspace with its own agent, one
// hidden workspace that is the owner's alone. An update changes nothing there until an owner says so.
test('teams already on: nothing anyone sees, recalls or is given changes', async (t) => {
  const { db, tasks, make } = await company(t, 'one');
  db.prepare("DELETE FROM meta WHERE key = 'teams_share'").run();
  const [work, mine] = [make('Work'), make('Personal')];
  assert.equal(T.team(db, make('Later')).entry, 'closed', 'a workspace made later is not open either');
  T.saveTeam(db, mine, { entry: 'hidden' }, 1);
  const staff = Number(await addPerson(db, { email: 's@example.test', name: 's', role: 'member', password: PW }));
  T.setPeople(db, work, [staff], 1);
  const a = agentById(db, addAgent(db, { name: 'Work assistant' }).id);
  saveAgentAccess(db, a.id, { limited: true, workspaces: [work] });
  const mk = async (brand, owner) => db.prepare('SELECT * FROM tasks WHERE ref = ?').get((await tasks.create({ brand, title: 'Work', brief: 'b', start: false, owner: String(owner) })).ref);
  const [p, w] = [await mk('Personal', 1), await mk('Work', staff)];
  assert.equal(T.sharesByDefault(db), false);
  assert.deepEqual([...T.personReach(db, staff)].filter((x) => x === mine), []);
  assert.equal(T.runSees(db, staff, w.id, p.id), false);
  assert.equal(agentCanSee(db, agentById(db, a.id), p), false);
  assert.deepEqual(T.openTeams(db), []);
  assert.deepEqual(T.memoryScopes(db, staff, w.id), { keep: T.scopeOf(work), read: [T.scopeOf(work)] });
});
