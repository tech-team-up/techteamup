import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addPerson, setOwner } from '../src/auth.js';
import { canSee, savePerson, scopeFor, visibleWorkspaces } from '../src/people.js';
import { ensureTag, openDb } from '../src/db.js';
import { memberOf, teamRunNote } from '../src/runscope.js';
import * as T from '../src/teams.js';
import { setup } from './helpers.js';

const PW = 'correct horse battery staple';
async function company(t) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const { db, tasks } = ctx;
  await setOwner(db, 'owner@example.test', PW);
  const add = async (name, role = 'member') => Number(await addPerson(db, { email: `${name}@example.test`, name, role, password: PW }));
  const [a, b] = db.prepare('SELECT id, name FROM brands ORDER BY sort, id LIMIT 2').all();
  const task = async (brand, owner = null) => db.prepare('SELECT * FROM tasks WHERE ref = ?').get((await tasks.create({ brand: brand.name, title: `Work in ${brand.name}`, brief: 'b', start: false, ...(owner ? { owner: String(owner) } : {}) })).ref);
  return { ...ctx, a, b, add, task };
}

test('teams off: people see exactly what they did before', async (t) => {
  const { db, a, add, task } = await company(t);
  const staff = await add('staff');
  savePerson(db, staff, { access: { workspace: [String(a.id)] } });
  assert.equal(T.teamsOn(db), false);
  assert.equal(scopeFor(db, { id: 1, role: 'admin' }), null);
  assert.ok(canSee(db, { id: staff, role: 'member' }, await task(a)));
});

test('switching teams on changes nobody\'s view', async (t) => {
  const { db, a, b, add, task } = await company(t);
  const staff = await add('staff');
  const admin = await add('admin', 'admin');
  savePerson(db, staff, { access: { workspace: [String(a.id)] } });
  const [x, y] = [await task(a), await task(b)];
  const view = () => [1, admin, staff].map((id) => [x, y].map((k) => canSee(db, { id, role: id === staff ? 'member' : 'admin' }, k)));
  const before = view();
  T.switchOn(db, 1);
  assert.deepEqual(view(), before);
  assert.deepEqual(before, [[true, true], [true, true], [true, false]]);
  assert.deepEqual([...visibleWorkspaces(db, { id: staff, role: 'member' })], [a.id]);
  assert.deepEqual(T.ownerIds(db), [1, admin]);
});

test('only an owner changes the structure, and an admin can\'t let themselves in', async (t) => {
  const { db, a, add } = await company(t);
  T.switchOn(db, 1);
  const admin = await add('runs-it', 'admin'); // added after: an admin, not an owner
  assert.equal(T.isOwner(db, admin), false);
  assert.throws(() => T.setPeople(db, a.id, [admin], admin), /Only a company owner/);
  assert.throws(() => T.setStanding(db, admin, 'owner', admin), /Only a company owner/);
  assert.throws(() => T.saveTeam(db, a.id, { entry: 'open' }, admin), /Only a company owner/);
  assert.throws(() => T.setStanding(db, 1, null, 1), /always a company owner/);
});

test('a private task: its lead only, an owner by giving a reason, and it is recorded', async (t) => {
  const { db, a, add, task } = await company(t);
  const [one, two] = [await add('one'), await add('two')];
  T.switchOn(db, 1);
  T.setPeople(db, a.id, [one, two], 1);
  const x = await task(a, one);
  assert.ok(T.personSees(db, two, x.id));
  T.setPrivate(db, x.id, true, one);
  assert.deepEqual(T.audience(db, x.id), [one]);
  assert.throws(() => T.openPrivate(db, two, x.id, 'curious'), /can't be opened/);
  assert.throws(() => T.openPrivate(db, 1, x.id, '  '), /your reason/);
  T.openPrivate(db, 1, x.id, 'Cover for sickness');
  assert.deepEqual(T.audience(db, x.id), [1, one]);
  assert.match(T.teamLog(db)[0].what, /Opened the private task .* Cover for sickness/);
  // Shared and made private again: the reason has to be given again.
  T.setPrivate(db, x.id, false, one);
  T.setPrivate(db, x.id, true, one);
  assert.deepEqual(T.audience(db, x.id), [one]);
  T.saveTeam(db, a.id, { owner_view: 'none' }, 1);
  assert.throws(() => T.openPrivate(db, 1, x.id, 'x'), /can't be opened/);
  T.saveTeam(db, a.id, { owner_view: 'all' }, 1);
  assert.deepEqual(T.audience(db, x.id), [1, one]);
});

test('a run carries nothing into a task that its other readers may not read', async (t) => {
  const { db, a, b, add, task } = await company(t);
  const [both, onlyA] = [await add('both'), await add('only-a')];
  T.switchOn(db, 1);
  T.setPeople(db, a.id, [both, onlyA], 1);
  T.setPeople(db, b.id, [both], 1);
  const [inA, inB, mine] = [await task(a), await task(b), await task(a, both)];
  T.setPrivate(db, mine.id, true, both);
  assert.ok(T.personSees(db, both, inB.id));
  assert.equal(T.runSees(db, both, inA.id, inB.id), false, 'team B stays out of a team A task');
  assert.equal(T.runSees(db, both, inA.id, mine.id), false, 'their private task stays out of a shared one');
  assert.equal(T.runSees(db, 1, inA.id, inB.id), false, 'an owner\'s run too');
  assert.ok(T.runSees(db, both, mine.id, inA.id), 'private work can read the team\'s');
  T.setPeople(db, a.id, [onlyA], 1);
  assert.equal(T.runSees(db, both, inA.id, inA.id), false, 'moved out mid-run');
});

test('memory: shared work is the team\'s, private work the person\'s, and a run is told who reads it', async (t) => {
  const { db, a, add, task } = await company(t);
  T.switchOn(db, 1);
  assert.equal(memberOf(db, 1), null, 'one owner and nobody else: runs as before');
  const one = await add('one');
  T.setPeople(db, a.id, [one], 1);
  const x = await task(a, one);
  assert.equal(memberOf(db, 1).id, 1, 'once staff share it, an owner\'s run is limited too');
  assert.equal(T.memoryPlace(db, one, x.id).id, `team-${a.id}`);
  assert.equal(T.memoryPlace(db, one, { team: a.id, own: true }), null);
  assert.match(T.readersNote(db, one, x.id), /read by everyone here: one, /);
  T.setPrivate(db, x.id, true, one);
  assert.equal(T.memoryPlace(db, one, x.id), null);
  assert.match(teamRunNote(db, 'KEY', { id: one, label: 'one' }, x.id), /Only one reads this/);
});

test('memory: a second company owner leaves the first one\'s assistant with what it knows about them', async (t) => {
  const { db, a, b, add, task } = await company(t);
  const staff = await add('staff');
  T.switchOn(db, 1);
  T.setSharing(db, false, 1);
  T.setPeople(db, a.id, [staff], 1);
  T.saveTeam(db, b.id, { entry: 'hidden' }, 1);
  const [mine, shared] = [await task(b), await task(a)];
  const places = (uid) => [T.memoryPlace(db, uid, mine.id), T.memoryPlace(db, uid, { team: b.id, own: false }), T.memoryPlace(db, uid, shared.id)?.id];
  const before = places(1);
  assert.deepEqual(before, [null, null, `team-${a.id}`]);
  const second = await add('second', 'admin');
  T.setStanding(db, second, 'owner', 1);
  assert.ok(T.personSees(db, second, mine.id));
  assert.deepEqual(places(1), before, 'the first owner\'s stays where it was');
  assert.deepEqual(places(second), before, 'the second one\'s is their own, never the first one\'s');
  // Somebody else let in: it is the workspace\'s again, so nothing of the owner\'s own comes back in it.
  T.setPeople(db, b.id, [staff], 1);
  assert.equal(T.memoryPlace(db, 1, mine.id).id, `team-${b.id}`);
  T.setPeople(db, b.id, [], 1);
  // A private task another owner follows keeps to itself.
  T.setPrivate(db, mine.id, true, 1);
  db.prepare('INSERT INTO task_watchers (task_id, user_id, created_at) VALUES (?, ?, 1)').run(mine.id, second);
  assert.equal(T.memoryPlace(db, 1, mine.id).id, `task-${mine.id}`);
  T.setPrivate(db, mine.id, false, 1);
  // With sharing on the owners share the place, and each still has their own in it.
  T.setSharing(db, true, 1);
  const s = T.memoryScopes(db, 1, mine.id);
  assert.equal(s.keep, T.scopeOf(b.id));
  assert.ok(s.read.includes(T.ownScope(1)) && !s.read.includes(T.ownScope(second)));
  assert.ok(!T.memoryScopes(db, 1, shared.id).read.includes(T.ownScope(1)), 'never in work staff read');
});

test('leaving a team ends what they watched in it; what they lead stays theirs', async (t) => {
  const { db, a, add, task } = await company(t);
  const [one, two] = [await add('one'), await add('two')];
  T.switchOn(db, 1);
  T.setPeople(db, a.id, [one, two], 1);
  const [x, y] = [await task(a, one), await task(a, two)];
  db.prepare('INSERT INTO task_watchers (task_id, user_id, created_at) VALUES (?, ?, 1)').run(x.id, two);
  T.setPeople(db, a.id, [one], 1);
  assert.equal(T.personSees(db, two, x.id), false);
  assert.ok(T.personSees(db, two, y.id));
});

test('starting shapes, adding and removing teams', async (t) => {
  const { db, task } = await company(t);
  const make = (name) => ensureTag(db, name, 'brand').brand_id;
  for (const shape of Object.keys(T.STARTS)) {
    const two = openDb(':memory:');
    await setOwner(two, 'owner@example.test', PW);
    T.startTeams(two, shape, (name) => ensureTag(two, name, 'brand').brand_id, 1);
    for (const [, name] of T.STARTS[shape]) assert.ok(T.allTeams(two).some((x) => x.name === name), `${shape}: ${name}`);
    two.close();
  }
  T.startTeams(db, 'departments', make, 1);
  const fin = T.allTeams(db).find((x) => x.name === 'Finance');
  const inside = make('Payroll'); // made after teams are on: nobody but the owners is in it
  assert.deepEqual(T.peopleIn(db, inside), []);
  T.saveTeam(db, inside, { parent_id: fin.brand_id }, 1);
  await task({ id: fin.brand_id, name: 'Finance' });
  assert.throws(() => T.removeTeam(db, fin.brand_id, 1), /can't be removed/);
  const ops = T.allTeams(db).find((x) => x.name === 'Operations');
  T.saveTeam(db, inside, { parent_id: ops.brand_id }, 1);
  T.removeTeam(db, ops.brand_id, 1);
  assert.equal(T.team(db, ops.brand_id), null);
  assert.equal(T.team(db, inside).parent_id, ops.parent_id, 'a team inside it moves up');
});

test('who a run is filed under in the agent\'s memory, and when an ask says who it is for', async (t) => {
  const { db, a, add, tasks, adapter } = await company(t);
  const sent = [];
  const was = adapter.startRun.bind(adapter);
  adapter.startRun = (o) => {
    sent.push(o);
    return was(o);
  };
  const run = async (owner, isPrivate) => {
    const { ref } = await tasks.create({ brand: a.name, title: 'Work', brief: 'b', owner: String(owner), isPrivate });
    const { session_id: id } = db.prepare('SELECT session_id FROM tasks WHERE ref = ?').get(ref);
    for (let i = 0; i < 200 && !sent.some((o) => o.sessionId === id); i++) await new Promise((r) => setTimeout(r, 20));
    return sent.find((o) => o.sessionId === id);
  };
  T.switchOn(db, 1);
  assert.equal(T.asksWho(db), false, 'only owners have a login');
  assert.equal((await run(1, false)).author.id, '1');
  const one = await add('one');
  T.setPeople(db, a.id, [one], 1);
  assert.equal(T.asksWho(db), true);
  const shared = await run(one, false);
  assert.equal(shared.author.id, `team-${a.id}`);
  assert.match(shared.input, /This is read by everyone here/);
  assert.equal((await run(one, true)).author.id, String(one));
});
