import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { ensureTag } from '../src/db.js';
import { mainAgent } from '../src/people.js';
import { bindRunKey, issueRunKey } from '../src/runscope.js';
import * as T from '../src/teams.js';
import * as U from '../src/teamuse.js';
import { quiet, setup } from './helpers.js';

const PW = 'correct horse battery staple';
async function start(t) {
  const ctx = setup();
  const { db, tasks } = ctx;
  await setOwner(db, 'owner@example.test', PW);
  T.startTeams(db, 'departments', (n) => ensureTag(db, n, 'brand').brand_id, 1);
  T.setSharing(db, false, 1); // as an install that had workspace access before sharing was the default
  for (const x of T.allTeams(db)) if (x.name !== 'Company-wide') T.saveTeam(db, x.brand_id, { entry: 'closed' }, 1); // closed teams
  const team = Object.fromEntries(T.allTeams(db).map((x) => [x.name, x.brand_id]));
  const who = { owner: 1 };
  for (const [k, teams] of [['fin', ['Finance']], ['fin2', ['Finance']], ['ops', ['Operations']], ['both', ['Finance', 'Operations']]]) {
    who[k] = Number(await addPerson(db, { email: `${k}@example.test`, name: k, role: 'member', password: PW }));
    for (const x of teams) T.setPeople(db, team[x], [...T.peopleIn(db, team[x]), who[k]], 1);
  }
  const task = async (brand, by, isPrivate = false) => {
    const { ref } = await tasks.create({ brand, title: 'Work', brief: 'b', start: false, owner: String(who[by]), isPrivate });
    const row = db.prepare('SELECT * FROM tasks WHERE ref = ?').get(ref);
    db.prepare('UPDATE tasks SET session_id = ? WHERE id = ?').run(`s-${ref}`, row.id);
    return { ...row, session_id: `s-${ref}` };
  };
  const app = createApp({ db, tasks, adapter: ctx.adapter, auth: createAuth({ db, log: quiet, bearer: 'account' }), mcpToken: 'account', urgentToken: 'u', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const post = async (path, body, key = 'account') => (await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${key}` }, body: JSON.stringify(body) })).json();
  const call = async (name, args) => {
    const r = await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    return JSON.parse(r.result.content[0].text);
  };
  const run = (by, x) => {
    const k = issueRunKey(db, who[by], { taskId: x.id });
    bindRunKey(k, `run-${x.ref}`);
    return k.token;
  };
  return { db, team, who, task, post, call, run };
}

test('a team skill is read where its team\'s work is read, and nowhere else', async (t) => {
  const { db, task, call, run, team } = await start(t);
  const [fin, ops, both, all] = [await task('Finance', 'fin'), await task('Operations', 'ops'), await task('Operations', 'both'), await task('Company-wide', 'owner')];
  assert.equal((await call('team_skill_save', { run: run('fin', fin), name: 'Chase invoices', about: 'When one is late', body: 'Quokka steps' })).saved, 'new');
  assert.equal((await call('team_skill_save', { run: run('owner', all), name: 'Book leave', about: 'Holidays', body: 'Company steps' })).team, 'Company-wide');
  const names = async (by, x) => (await call('team_skill_list', { run: run(by, x) })).map((s) => s.name);
  assert.deepEqual(await names('fin', fin), ['Book leave', 'Chase invoices']);
  assert.deepEqual(await names('ops', ops), ['Book leave']);
  assert.deepEqual(await names('both', both), ['Book leave'], 'someone in both teams, on an Operations task');
  assert.ok(!JSON.stringify(await call('team_skill_get', { run: run('both', both), name: 'Chase invoices' })).includes('Quokka'));
  assert.match((await call('team_skill_get', { run: run('fin', fin), name: 'chase invoices' })).body, /Quokka/);
  assert.match((await call('team_skill_list', {})).refused, /run key/, 'the account key alone');
  await call('team_skill_save', { run: run('fin', fin), name: 'Chase invoices', about: 'When one is late', body: 'Better steps' });
  assert.equal(db.prepare('SELECT body FROM team_skill_past').get().body, 'Quokka steps', 'what it said before is kept');
  assert.throws(() => U.removeSkill(db, U.skillsOf(db, team.Finance)[0].id, 2), /Only a company owner/);
});

test('what was learned in private is not taught to the team', async (t) => {
  const { task, call, run, db, team } = await start(t);
  const x = await task('Finance', 'fin', true);
  const r = await call('team_skill_save', { run: run('fin', x), name: 'Pay', about: 'a', body: 'Quokka' });
  assert.match(JSON.stringify(r), /fewer people than the workspace/);
  assert.equal(U.skillsOf(db, team.Finance).length, 0);
});

test('a connected account works only for the teams an owner chose, asked by conversation', async (t) => {
  const { db, task, post, team, who } = await start(t);
  const [fin, ops, both, mine, chat] = [await task('Finance', 'fin'), await task('Operations', 'ops'), await task('Operations', 'both'), await task('Sales', 'owner', true), 'cron-1'];
  const may = async (session, name = 'xero') => (await post('/api/agent/may', { session, name })).ok;
  await post('/api/agent/may', { seen: ['xero', 'gmail', '../etc'] });
  const main = mainAgent(db).id;
  assert.deepEqual(U.listConnections(db, main).map((c) => c.name), ['gmail', 'xero']);
  const view = async () => Promise.all([fin.session_id, ops.session_id, both.session_id, mine.session_id, chat, ''].map((s) => may(s)));
  assert.deepEqual(await view(), [false, false, false, true, false, false], 'not set: company owners\' own work only');
  U.setConnection(db, main, 'xero', { used_by: 'teams', teams: [team.Finance] }, 1);
  assert.deepEqual(await view(), [true, false, false, true, false, false]);
  U.setConnection(db, main, 'xero', { used_by: 'everyone' }, 1);
  assert.deepEqual(await view(), [true, true, true, true, true, true]);
  assert.equal(await may(fin.session_id, 'never-seen'), false);
  assert.equal(await may(fin.session_id, 'web'), true, 'the web is every team\'s at first');
  U.setConnection(db, main, 'web', { used_by: 'teams', teams: [team.Operations] }, 1);
  assert.deepEqual([await may(fin.session_id, 'web'), await may(ops.session_id, 'web')], [false, true]);
  assert.equal((await post('/api/agent/may', { session: fin.session_id, name: 'xero' }, 'wrong')).ok, false);
  assert.throws(() => U.setConnection(db, main, 'xero', { used_by: 'everyone' }, who.fin), /Only a company owner/);
});
