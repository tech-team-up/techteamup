import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { names, readNamesFrom } from '../src/names.js';
import { listAgents, mainAgent, migrateNames, ownerName, saveAgentAbout } from '../src/people.js';
import { appClock, cityOf, hostZone, loadClock, saveClock, setClock } from '../src/clock.js';
import { stamp, zoneOf } from '../public/when.js';
import { isSelfAgent, selfAgent, setSelfAgent } from '../src/self.js';
import { isAgent, isMainAgent, setAgentNames, whoChoices, whoName } from '../src/processes.js';
import { agentName, claudeAccountId, loadAccountAliases, setAccountAliases } from '../src/runs.js';
import { runInstructions } from '../src/tasks.js';
import { applyInstall, installSnapshot } from '../src/install.js';
import { Worker } from 'node:worker_threads';
import { quiet, setup } from './helpers.js';

// Nothing of a particular install lives in the code: names, the clock, the agent's own rules and the
// add-on bridges' ids all come from the install's database and settings.

const PW = 'correct horse battery staple';
const UK = { zone: 'Europe/London', label: 'UK', language: 'UK English' };

test('the owner and agent names come from the database, and an older env file is read in once', async (t) => {
  const { db, tasks } = setup();
  t.after(() => {
    tasks.stop();
    readNamesFrom({ owner: () => '', assistant: () => '' });
  });
  await setOwner(db, 'owner@example.test', PW);
  readNamesFrom({ owner: () => ownerName(db), assistant: () => mainAgent(db)?.name || '' });
  assert.equal(names.owner, 'the owner', 'with no name given, the rules say "the owner"');
  assert.equal(names.assistant, 'Assistant');
  assert.deepEqual(migrateNames(db, { OWNER_NAME: 'Alex', ASSISTANT_NAME: 'Max' }), ['OWNER_NAME', 'ASSISTANT_NAME']);
  assert.equal(names.owner, 'Alex');
  assert.equal(names.assistant, 'Max');
  // Once set, the env file never overwrites what was chosen in the app.
  saveAgentAbout(db, mainAgent(db).id, { name: 'Ash' });
  assert.deepEqual(migrateNames(db, { OWNER_NAME: 'Someone', ASSISTANT_NAME: 'Other' }), []);
  assert.equal(names.owner, 'Alex');
  assert.equal(names.assistant, 'Ash');
  assert.match(runInstructions({ ref: 'SC-1', title: 'x', brand: 'SC', tags: [] }, 'https://app.test'), /one line of what Alex needs to know now/);
  assert.throws(() => saveAgentAbout(db, mainAgent(db).id, { name: '  ' }), /Give the agent a name/);
  assert.throws(() => saveAgentAbout(db, mainAgent(db).id, { name: 'x'.repeat(41) }), /40 characters at most/);
  assert.throws(() => saveAgentAbout(db, 999, { name: 'Ghost' }), /No such agent/);
});

test('Admin settings > Agents saves the agent\'s name and its rules, which every run of that agent then carries', async (t) => {
  const ctx = setup();
  await setOwner(ctx.db, 'owner@example.test', PW);
  await addPerson(ctx.db, { email: 'priya@example.test', name: 'Priya', role: 'member', password: PW });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth: createAuth({ db: ctx.db, log: quiet, bearer: 'secret' }), mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = async (email) => (await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: new URLSearchParams({ email, password: PW }) })).headers.get('set-cookie').split(';')[0];
  const form = (cookie, p, pairs) => fetch(base + p, { method: 'POST', redirect: 'manual', headers: { cookie, Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(pairs).toString() });
  const agent = listAgents(ctx.db)[0];
  const member = await login('priya@example.test');
  assert.equal((await form(member, `/admin/agents/${agent.id}/about`, [['name', 'Nope']])).status, 403);
  assert.equal((await fetch(`${base}/admin/general`, { redirect: 'manual', headers: { cookie: member } })).status, 403);
  const owner = await login('owner@example.test');
  const rules = 'Use our browser helper for human-only steps.';
  const res = await form(owner, `/admin/agents/${agent.id}/about`, [['name', 'Max'], ['rules', rules]]);
  assert.equal(res.status, 303);
  assert.equal(listAgents(ctx.db)[0].name, 'Max');
  assert.equal(listAgents(ctx.db)[0].rules, rules);
  const html = await (await fetch(`${base}/admin/agents`, { headers: { cookie: owner } })).text();
  assert.match(html, /<legend>Name and rules<\/legend>/);
  assert.match(html, /name="name" value="Max"/);
  assert.ok(html.includes(`>${rules}</textarea>`));
  const bad = await form(owner, `/admin/agents/${agent.id}/about`, [['name', '']]);
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /Give the agent a name/);
  // A task worked by that agent gets the rules, after the app's own.
  const t1 = await ctx.tasks.create({ brand: 'SC', title: 'With rules', brief: 'b', start: true });
  await new Promise((r) => setTimeout(r, 50));
  const run = ctx.adapter.runs.find((r) => r.instructions?.includes(`task ${t1.ref}`));
  assert.ok(run, 'the task started a run');
  assert.ok(run.instructions.includes(`Rules from this install for Max:\n${rules}`));
});

test('Time and language: the clock and reply language are settings, and an older install keeps the UK', async (t) => {
  t.after(() => setClock(UK));
  const fresh = setup();
  fresh.tasks.stop();
  const c = loadClock(fresh.db);
  assert.equal(c.zone, hostZone(), 'a new install starts on its host\'s zone');
  assert.equal(c.label, cityOf(hostZone()));
  assert.equal(c.language, 'English');
  const older = setup();
  t.after(() => older.tasks.stop());
  await older.tasks.create({ brand: 'SC', title: 'Old work', brief: 'b', start: false });
  assert.deepEqual(loadClock(older.db), UK, 'an install with work and no clock saved keeps what it always showed');
  assert.throws(() => saveClock(older.db, { zone: 'Mars/Olympus', language: 'English' }), /Pick a time zone/);
  assert.throws(() => saveClock(older.db, { zone: 'America/New_York', language: '' }), /which language/);
  const saved = saveClock(older.db, { zone: 'America/New_York', label: '', language: 'US English' });
  assert.deepEqual(saved, { zone: 'America/New_York', label: 'New York', language: 'US English' });
  assert.equal(zoneOf(), 'America/New_York', 'the shared time formatter follows the zone');
  // 03:30 UTC on 2 Dec is 22:30 the evening before in New York.
  assert.equal(stamp(Date.UTC(2026, 11, 2, 3, 30), { nowMs: Date.UTC(2026, 11, 1, 23, 0) }), '22:30');
  const text = runInstructions({ ref: 'SC-1', title: 'x', brand: 'SC', tags: [] }, 'https://app.test');
  assert.match(text, /"today" \(until midnight New York\)/);
  assert.doesNotMatch(text, /\bUK\b/);
  assert.deepEqual(loadClock(older.db), { zone: 'America/New_York', label: 'New York', language: 'US English' }, 'kept across a restart');
  assert.equal(appClock.zone, 'America/New_York');
});

test('the add-on bridges name this app\'s own agent by a setting, and other agents read by their own names', (t) => {
  t.after(() => setSelfAgent('main'));
  assert.equal(selfAgent.id, 'main');
  assert.ok(isSelfAgent('main') && isSelfAgent('') && !isSelfAgent('ash'));
  setSelfAgent('hostagent');
  assert.ok(isSelfAgent('hostagent') && !isSelfAgent('main'));
  assert.equal(agentName('ash'), 'Ash');
  assert.equal(agentName('hostagent'), names.assistant);
  setSelfAgent('Not valid!');
  assert.equal(selfAgent.id, 'hostagent', 'a malformed id is ignored');
});

test('older account labels read as the account they are, from the install\'s own list', (t) => {
  t.after(() => setAccountAliases({}));
  const { db, tasks } = setup();
  tasks.stop();
  loadAccountAliases(db);
  assert.equal(claudeAccountId('backup-a'), 'backup-a');
  db.prepare("INSERT INTO meta (key, value) VALUES ('account_aliases', ?)").run(JSON.stringify({ 'backup-a': 'ops@example.com', constructor: 'x' }));
  loadAccountAliases(db);
  assert.equal(claudeAccountId('backup-a'), 'ops@example.com');
  assert.equal(claudeAccountId('ash:backup-a'), 'ops@example.com');
  assert.equal(claudeAccountId('toString'), 'toString', 'only the install\'s own entries');
});

test('a process step\'s who is an agent when it names one of the install\'s agents, else a person', (t) => {
  t.after(() => setAgentNames(() => [names.assistant]));
  setAgentNames(() => ['Max', 'Ash']);
  assert.ok(isAgent('max') && isAgent('Ash') && !isAgent('priya') && !isAgent(''));
  assert.ok(isMainAgent(names.assistant) && !isMainAgent('ash'));
  assert.equal(whoName('ash'), 'Ash');
  assert.equal(whoName('priya'), 'Priya');
  assert.deepEqual(whoChoices(['Priya', 'max', '']), ['max', 'ash', 'priya']);
});

test('worker threads work with the install\'s own settings: they are sent with every job and applied first', async (t) => {
  t.after(() => {
    setSelfAgent('main');
    setClock(UK);
    setAccountAliases({});
  });
  setSelfAgent('hostagent');
  setClock({ zone: 'America/New_York', label: 'New York', language: 'US English' });
  setAccountAliases({ 'backup-a': 'ops@example.com' });
  const snap = installSnapshot();
  assert.deepEqual({ self: snap.self, zone: snap.clock.zone, aliases: snap.aliases }, { self: 'hostagent', zone: 'America/New_York', aliases: { 'backup-a': 'ops@example.com' } });
  // A fresh thread starts on the defaults until it applies what it was sent.
  const src = `
    const { parentPort } = require('node:worker_threads');
    parentPort.on('message', async (install) => {
      const { selfAgent } = await import(${JSON.stringify(new URL('../src/self.js', import.meta.url).href)});
      const { appClock } = await import(${JSON.stringify(new URL('../src/clock.js', import.meta.url).href)});
      const { claudeAccountId } = await import(${JSON.stringify(new URL('../src/accounts.js', import.meta.url).href)});
      const { applyInstall } = await import(${JSON.stringify(new URL('../src/install.js', import.meta.url).href)});
      const before = [selfAgent.id, appClock.zone, claudeAccountId('backup-a')];
      applyInstall(install);
      parentPort.postMessage({ before, after: [selfAgent.id, appClock.zone, claudeAccountId('backup-a')] });
    });`;
  const w = new Worker(src, { eval: true });
  t.after(() => w.terminate());
  const got = await new Promise((r) => {
    w.once('message', r);
    w.postMessage(snap);
  });
  assert.deepEqual(got.before, ['main', 'UTC', 'backup-a']);
  assert.deepEqual(got.after, ['hostagent', 'America/New_York', 'ops@example.com']);
  applyInstall(null); // nothing sent: nothing changes
  assert.equal(selfAgent.id, 'hostagent');
});
