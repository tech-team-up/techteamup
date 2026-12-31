import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { ensureTag, findTag, getTask, needsCounts } from '../src/db.js';
import { addAgent, agentById, agentWorkspaces, mainAgent, mayUseAgent, person, saveAgentAbout, saveAgentAccess, saveWorkspaceRule, teamAgent, walledFrom, workerOf, workspaceRule } from '../src/people.js';
import { createNotifier } from '../src/notify.js';
import { ensureProject } from '../src/projects.js';
import { bindRunKey, issueRunKey } from '../src/runscope.js';
import * as T from '../src/teams.js';
import { askAboutNew, lastWorkspace, madeWorkspace } from '../src/whosees.js';
import { quiet, setup } from './helpers.js';

const PW = 'correct horse battery staple';
async function start(t, { staff = true, teams = true } = {}) {
  const ctx = setup();
  const { db, tasks } = ctx;
  await setOwner(db, 'owner@example.test', PW);
  const id = {};
  if (staff) for (const n of ['Ana', 'Bo']) id[n] = Number(await addPerson(db, { email: `${n.toLowerCase()}@example.test`, name: n, role: 'member', password: PW }));
  const shop = ensureTag(db, 'Shop', 'brand').brand_id;
  if (teams) {
    T.switchOn(db);
    T.setSharing(db, true, 1);
    T.saveTeam(db, shop, { entry: 'open' }, 1);
    if (staff) T.setPeople(db, shop, [id.Ana], 1);
  }
  const told = [];
  const notifier = { whoSees: async (w, url) => told.push([w.name, url]) };
  const app = createApp({ db, tasks, notifier, adapter: ctx.adapter, auth: createAuth({ db, log: quiet, delayMs: 1 }), mcpToken: 'k', urgentToken: 'u', log: quiet });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => { tasks.stop(); server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const tool = async (name, args) => (await fetch(`${base}/mcp`, { method: 'POST', headers: { Authorization: 'Bearer k', 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })).text();
  const as = async (who) => {
    const r = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ email: `${who}@example.test`, password: PW, next: '/' }) });
    const cookie = r.headers.get('set-cookie').split(';')[0];
    const go = async (path, body, type = 'application/x-www-form-urlencoded') => {
      const x = await fetch(base + path, { redirect: 'manual', method: body ? 'POST' : 'GET', headers: { cookie, Origin: base, Accept: type.includes('json') ? 'application/json' : 'text/html', ...(body ? { 'Content-Type': type } : {}) }, body: body && (type.includes('json') ? JSON.stringify(body) : new URLSearchParams(body)) });
      return { status: x.status, text: await x.text(), to: x.headers.get('location') };
    };
    return go;
  };
  // The assistant working for the owner, on work only the owner reads.
  const run = async () => {
    if (!teams || !staff) return {}; // nobody to keep apart: runs carry no key
    const t = getTask(db, (await tasks.create({ brand: 'Shop', title: 'Set it up', brief: 'b', start: false, owner: '1', isPrivate: true })).ref);
    const k = issueRunKey(db, 1, { taskId: t.id });
    bindRunKey(k.token, `run-${t.ref}`);
    return { run: k.token };
  };
  const made = async (name = 'HR and pay') => {
    const said = await tool('tag_set', { name, kind: 'brand', ...(await run()) });
    if (!findTag(db, name)) throw new Error(said.slice(0, 600));
    return { said, id: findTag(db, name).brand_id };
  };
  return { ...ctx, id, shop, told, tool, run, as, made };
}

test('a workspace the assistant makes is the owners\' alone, its name too, until one of them answers', async (t) => {
  const c = await start(t);
  const { said, id } = await c.made();
  assert.match(said, /Only company owners, until one of them answers/);
  assert.deepEqual(c.told, [['HR and pay', `/workspaces/${id}/who`]]);
  const ref = (await c.tasks.create({ brand: 'HR and pay', title: 'Pay review', brief: 'b', start: false })).ref;
  const [ana, owner] = [await c.as('ana'), await c.as('owner')];
  for (const p of ['/', '/overview', '/search?q=Pay review', '/?tags=hr-and-pay']) assert.doesNotMatch((await ana(p)).text, /HR and pay|Pay review<|\/who"/, p);
  assert.equal((await ana(`/t/${ref}`)).status, 404);
  assert.equal((await ana(`/workspaces/${id}/who`)).status, 403);
  assert.equal((await ana(`/workspaces/${id}/who`, { who: 'all' })).status, 403);
  assert.equal(T.team(c.db, id).entry, 'hidden');
  // The owner has the card, counted like anything else that needs them.
  const home = (await owner('/')).text;
  assert.match(home, /Who should see HR and pay\?/);
  assert.match(home, new RegExp(`${mainAgent(c.db).name} made this workspace and put 1 task in it`));
  saveAgentAbout(c.db, mainAgent(c.db).id, { name: 'Penny & Co' });
  assert.match((await owner('/')).text, /Penny &amp; Co made this workspace/);
  assert.equal(madeWorkspace(c.db, id), 'Penny & Co');
  assert.doesNotMatch(home, /Nothing needs you/);
  assert.match(home, /id="tab-needs_you"[\s\S]*?<span class="tab-n">1<\/span>/);
  assert.equal(needsCounts(c.db, { id: 1 }).total, 1);
  assert.equal(needsCounts(c.db, { id: c.id.Ana }).total, 0);
  // Nothing chosen, or nobody ticked, changes nothing.
  assert.equal((await owner(`/workspaces/${id}/who`, { who: '' })).status, 400);
  assert.match((await owner(`/workspaces/${id}/who`, { who: 'some' })).text, /Tick at least one person/);
  assert.equal(T.needsAsking(c.db).length, 1);
  assert.equal((await owner(`/workspaces/${id}/who`, { who: 'some', people: String(c.id.Bo) })).status, 303);
  assert.equal(T.needsAsking(c.db).length, 0);
  assert.ok(T.personSees(c.db, c.id.Bo, getTask(c.db, ref).id));
  assert.ok(!T.personSees(c.db, c.id.Ana, getTask(c.db, ref).id));
  assert.doesNotMatch((await owner('/')).text, /Who should see HR/);
  assert.match((await owner(`/workspaces/${id}/who`)).to, /^\/admin\/teams\?team=/, 'answered: its settings from now on');
});

test('the other answers, and the assistant that works on it', async (t) => {
  const c = await start(t);
  const staff = addAgent(c.db, { name: 'Staff assistant', kind: 'hermes' });
  saveAgentAccess(c.db, staff.id, { limited: true, workspaces: [c.shop] });
  c.db.prepare("INSERT INTO connections (key, settings, updated_at) VALUES (?, '{}', 1)").run(`agent:${staff.key}`);
  const owner = await c.as('owner');
  const [a, b] = [(await c.made('Events')).id, (await c.made('Directors')).id];
  const page = (await owner(`/workspaces/${a}/who`)).text;
  for (const w of ['Which assistant works here', 'Staff assistant', 'Everyone in the company', 'All staff can read its work', 'Ana', 'Bo']) assert.ok(page.includes(w), w);
  assert.equal((await owner(`/workspaces/${a}/who`, { who: 'all', agent: 'main' })).status, 303);
  assert.equal(T.team(c.db, a).entry, 'open');
  assert.ok(T.personReach(c.db, c.id.Ana).has(a));
  assert.equal(workspaceRule(c.db, a).default_worker, '');
  assert.equal((await owner(`/workspaces/${b}/who`, { who: 'owners', agent: 'main' })).status, 303);
  assert.equal(T.team(c.db, b).entry, 'hidden');
  assert.ok(!T.personReach(c.db, c.id.Ana).has(b));
  assert.ok(!agentWorkspaces(c.db, agentById(c.db, staff.id)).has(b), 'an assistant not chosen gets no way in');
});

test('asked only when an assistant makes one, and only when there is something to ask', async (t) => {
  const c = await start(t);
  const owner = await c.as('owner');
  // A person making one is asked as they make it.
  await owner('/admin/teams/new', { name: 'By hand', entry: 'open', new_tasks: 'team', owner_view: 'logged', own_agent: '0' });
  assert.equal(T.team(c.db, findTag(c.db, 'By hand').brand_id).entry, 'open');
  await c.tool('tag_set', { name: 'Hosting', kind: 'work', ...(await c.run()) });
  assert.equal(T.needsAsking(c.db).length, 0);
  // Its own settings answer it too.
  const { id } = await c.made();
  T.saveTeam(c.db, id, { entry: 'closed' }, 1);
  assert.equal(T.needsAsking(c.db).length, 0);
  // Workspace access off, or nobody but the owner with a login: nothing to ask.
  const off = await start(t, { teams: false });
  assert.doesNotMatch((await off.made()).said, /who_sees_it/);
  const alone = await start(t, { staff: false });
  assert.doesNotMatch((await alone.made()).said, /who_sees_it/);
  assert.equal(T.team(alone.db, findTag(alone.db, 'HR and pay').brand_id).entry, 'closed', 'still not open to whoever joins later');
});

test('one an owner adds with the + asks them next, with everyone picked, and Undo takes the question away', async (t) => {
  const c = await start(t);
  const owner = await c.as('owner');
  const add = async (value) => JSON.parse((await owner('/manage', { m: 'workspace:', do: 'add', value }, 'application/json')).text);
  const r = await add('Leases');
  const id = findTag(c.db, 'Leases').brand_id;
  assert.equal(r.go, `/workspaces/${id}/who`);
  assert.equal(T.team(c.db, id).entry, 'hidden', 'nobody sees it before the answer');
  const page = (await owner(r.go)).text;
  assert.match(page, /value="all" required checked/);
  assert.match(page, /owner added this workspace/);
  assert.doesNotMatch(page, /Your assistant made/);
  assert.equal((await owner(r.go, { who: 'all', agent: 'main' })).status, 303);
  assert.equal(T.team(c.db, id).entry, 'open');
  const u = await add('Mistake');
  assert.equal(T.needsAsking(c.db).length, 1);
  await owner('/manage/undo', { id: u.undo }, 'application/json');
  assert.equal(T.needsAsking(c.db).length, 0);
  // Nobody to ask about: straight to its page, as before.
  const alone = await start(t, { staff: false });
  const go = JSON.parse((await (await alone.as('owner'))('/manage', { m: 'workspace:', do: 'add', value: 'Leases' }, 'application/json')).text).go;
  assert.equal(go, '/w/leases');
});

test('moving a project names who will see it, before and after', async (t) => {
  const c = await start(t);
  const { id } = await c.made();
  const p = ensureProject(c.db, 'Contracts', id);
  const owner = await c.as('owner');
  const menu = JSON.parse((await owner(`/manage?m=project:${p.id}`, null, 'application/json')).text);
  assert.deepEqual(menu.workspaces.find((w) => w.id === c.shop).sees.words, 'owner, Ana and Bo');
  assert.equal(menu.workspaces.find((w) => w.id === id).sees.n, 1);
  const r = JSON.parse((await owner('/manage', { m: `project:${p.id}`, do: 'move', value: c.shop }, 'application/json')).text);
  assert.equal(r.text, 'Moved to Shop. Seen by owner, Ana and Bo');
});

test('an install whose table is from the first release keeps its questions', async (t) => {
  const c = await start(t);
  const { id } = await c.made();
  c.db.exec('ALTER TABLE team_asks DROP COLUMN made_by; ALTER TABLE team_asks DROP COLUMN made_agent');
  T.setupTeams(c.db);
  T.setupTeams(c.db);
  assert.deepEqual(T.needsAsking(c.db).map((w) => [w.id, w.made_by]), [[id, null]]);
  assert.equal(madeWorkspace(c.db, id), 'Your assistant', 'who made it was not kept');
});

test('with several assistants, the one that made a workspace is named', async (t) => {
  const c = await start(t);
  const a = addAgent(c.db, { name: 'Staff assistant', kind: 'hermes' });
  const since = lastWorkspace(c.db);
  const id = ensureTag(c.db, 'Returns', 'brand').brand_id;
  assert.equal(askAboutNew(c.db, since, a.id).length, 1);
  const sent = [];
  const n = createNotifier({ db: c.db, telegram: { send: async () => false }, env: {}, log: quiet });
  n.tell = async (task, line) => sent.push(line);
  await n.whoSees({ id, name: 'Returns' }, `/workspaces/${id}/who`);
  assert.match(sent[0], /^Staff assistant made this workspace\./);
});

// A managed client's shape: the main assistant is the owner's own, and staff's work goes to another.
async function managed(t) {
  const c = await start(t);
  const a = addAgent(c.db, { name: 'Staff assistant', kind: 'hermes' });
  saveAgentAccess(c.db, a.id, { limited: true, workspaces: [c.shop] });
  c.db.prepare("INSERT INTO connections (key, settings, updated_at) VALUES (?, '{}', 1)").run(`agent:${a.key}`);
  saveWorkspaceRule(c.db, c.shop, { default_worker: `agent:${a.id}` });
  T.saveTeam(c.db, c.shop, { own_agent: 1 }, 1);
  for (const n of ['Ana', 'Bo']) T.setAgentOff(c.db, c.id[n], false, 1);
  return { ...c, a, main: mainAgent(c.db) };
}
const picked = (html) => html.match(/name="agent" value="([^"]*)" required checked/)?.[1];

test('staff\'s work starts on the staff assistant, never on the owner\'s by default', async (t) => {
  const c = await managed(t);
  const owner = await c.as('owner');
  const add = async (value) => JSON.parse((await owner('/manage', { m: 'workspace:', do: 'add', value }, 'application/json')).text).go;
  const go = await add('Van hire');
  const id = findTag(c.db, 'Van hire').brand_id;
  assert.equal(picked((await owner(go)).text), String(c.a.id), 'open to staff: theirs');
  assert.equal(picked((await owner(`/workspaces/${(await c.made('Made by it')).id}/who`)).text), undefined, 'nobody chosen yet, so no assistant is either');
  assert.match((await owner(go, { who: 'all' })).text, /Choose which assistant works here/, 'nothing sent is not the main one');
  assert.equal(T.needsAsking(c.db).length, 2);
  assert.equal((await owner(go, { who: 'all', agent: String(c.a.id) })).status, 303);
  // Both workspaces are worked by it, and neither by the owner's own.
  for (const w of [c.shop, id]) {
    assert.equal(teamAgent(c.db, w).id, c.a.id);
    assert.equal(walledFrom(c.db, w, c.main), true);
  }
  const ana = person(c.db, c.id.Ana);
  assert.equal(mayUseAgent(c.db, ana, c.a.id), true);
  assert.equal(mayUseAgent(c.db, ana, c.main.id), false);
  for (const brand of ['Shop', 'Van hire']) assert.equal(getTask(c.db, (await c.tasks.create({ brand, title: 't', brief: 'b', start: false, owner: String(c.id.Ana) })).ref).worker, `agent:${c.a.id}`);
  // One for owners alone goes to the main one, and the staff assistant gets no way in.
  const mine = await add('Directors');
  const d = findTag(c.db, 'Directors').brand_id;
  await owner(mine, { who: 'owners', agent: 'main' });
  assert.equal(teamAgent(c.db, d).id, c.main.id);
  assert.ok(!agentWorkspaces(c.db, agentById(c.db, c.a.id)).has(d));
});

test('the new workspace form in Admin settings asks the same, and a missing answer makes nothing', async (t) => {
  const c = await managed(t);
  const owner = await c.as('owner');
  assert.equal(picked((await owner('/admin/teams?team=new')).text), String(c.a.id));
  const form = { name: 'Lettings', entry: 'open', new_tasks: 'team', owner_view: 'logged' };
  assert.match((await owner('/admin/teams/new', form)).text, /Choose which assistant works here/);
  assert.equal(findTag(c.db, 'Lettings'), null);
  assert.equal((await owner('/admin/teams/new', { ...form, agent: String(c.a.id) })).status, 303);
  assert.equal(teamAgent(c.db, findTag(c.db, 'Lettings').brand_id).id, c.a.id);
  assert.equal(teamAgent(c.db, c.shop).id, c.a.id, 'and the first still has its own');
});

test('chats: a workspace with its own assistant is talked about with that one, and the Group chat with the main one', async (t) => {
  const c = await managed(t);
  const runs = () => c.db.prepare("SELECT t.ref FROM task_runs r JOIN tasks t ON t.id = r.task_id WHERE t.status = 'chat'").all().map((r) => r.ref);
  const site = ensureProject(c.db, 'Website', c.shop);
  const shop = await c.tasks.ensureWorkspaceChat({ id: c.shop, name: 'Shop' });
  const project = await c.tasks.ensureChat(site);
  const group = await c.tasks.ensureChat(null);
  assert.deepEqual([shop, project, group].map((x) => workerOf(c.db, x).id), [c.a.id, c.a.id, c.main.id]);
  // The Group chat's row can sit in a workspace with its own assistant (the first one): it still answers.
  c.db.prepare('UPDATE tasks SET brand_id = ? WHERE id = ?').run(c.shop, group.id);
  await c.tasks.message(group.ref, 'How are we doing?', { by: 1 });
  for (let i = 0; i < 100 && !runs().includes('CHAT-0'); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(runs().includes('CHAT-0'));
  // So do a process's and a routine's with no workspace, whichever workspace their row landed in.
  const process = await c.tasks.ensureProcessChat({ id: 9, name: 'Publishing' });
  c.db.prepare('UPDATE tasks SET brand_id = ? WHERE id = ?').run(c.shop, process.id);
  const routine = (name) => ({ id: Number(c.db.prepare('INSERT INTO task_types (name, cron_job_id, enabled) VALUES (?, ?, 1)').run(name, `main:${name}`).lastInsertRowid), name });
  const loose = routine('Nightly');
  const looseChat = await c.tasks.ensureRoutineChat(loose);
  c.db.prepare('UPDATE tasks SET brand_id = ? WHERE id = ?').run(c.shop, looseChat.id);
  const tagged = routine('Shop check');
  c.db.prepare('INSERT INTO type_tags (type_id, tag_id, pos) VALUES (?, ?, 0)').run(tagged.id, findTag(c.db, 'Shop').id);
  const taggedChat = await c.tasks.ensureRoutineChat(tagged);
  assert.deepEqual([process, looseChat, taggedChat].map((x) => workerOf(c.db, getTask(c.db, x.ref)).id), [c.main.id, c.main.id, c.a.id]);
  // Without its own, as before.
  T.saveTeam(c.db, c.shop, { own_agent: 0 }, 1);
  assert.equal(workerOf(c.db, shop).id, c.main.id);
});

test('a task in a workspace with its own assistant can\'t be handed to the main one', async (t) => {
  const c = await managed(t);
  const { ref } = await c.tasks.create({ brand: 'Shop', title: 't', brief: 'b', start: false });
  assert.throws(() => c.tasks.assign(ref, { worker: c.main.name }), /Shop has its own assistant/);
  assert.equal(workerOf(c.db, getTask(c.db, ref)).id, c.a.id);
  c.tasks.assign(ref, { worker: 'Ana' });
  assert.equal(workerOf(c.db, getTask(c.db, ref)).name, 'Ana');
});

test('Admin settings: a refused save changes nothing, and the form comes back as it was sent', async (t) => {
  const c = await managed(t);
  const owner = await c.as('owner');
  // Its own assistant switched on with one that can't be it: refused, and the workspace's work goes on.
  const office = ensureTag(c.db, 'Office', 'brand').brand_id;
  T.saveTeam(c.db, office, { entry: 'open' }, 1);
  const before = T.team(c.db, office);
  const r = await owner(`/admin/teams/${office}`, { name: 'Head office', entry: 'closed', new_tasks: 'team', owner_view: 'logged', own_agent: '1', people: String(c.id.Bo), default_worker: `agent:${c.a.id}`, assign_to: 'both' });
  assert.equal(r.status, 400);
  assert.match(r.text, /is limited to other workspaces/);
  assert.deepEqual(T.team(c.db, office), before, 'nothing of it was saved');
  assert.deepEqual(T.peopleIn(c.db, office), []);
  assert.equal(teamAgent(c.db, office).id, c.main.id);
  // A name already used: the choice of owners only is still there to save with the next name.
  const bad = await owner('/admin/teams/new', { name: 'Shop', entry: 'hidden', new_tasks: 'private', owner_view: 'none', agent: 'main', people: '1' });
  assert.match(bad.text, /already something called Shop/);
  for (const [name, value] of [['entry', 'hidden'], ['new_tasks', 'private'], ['owner_view', 'none']]) assert.match(bad.text, new RegExp(`name="${name}" value="${value}"[^>]*checked`), name);
  assert.equal(picked(bad.text), 'main');
  assert.match(bad.text, /<input type="hidden" name="people" value="1">/);
  // Sharing off: a new one starts closed with nobody in it, so with the main assistant.
  T.setSharing(c.db, false, 1);
  assert.equal(picked((await owner('/admin/teams?team=new')).text), 'main');
});

test('the assistant chosen brings the workspace\'s open tasks with it, and removing it leaves them waiting for the next', async (t) => {
  const c = await managed(t);
  const owner = await c.as('owner');
  const worked = (ref) => workerOf(c.db, getTask(c.db, ref)).name;
  // Filed by the main assistant in a workspace it made, before the owner says who sees it.
  const { id } = await c.made('Van hire');
  const file = async (title) => (await c.tasks.create({ brand: 'Van hire', title, brief: 'b', start: false })).ref;
  const [open, done, person2] = [await file('Price the vans'), await file('Old one'), await file('Ring them')];
  c.db.prepare("UPDATE tasks SET status = 'done' WHERE ref = ?").run(done);
  c.tasks.assign(person2, { worker: 'Ana' });
  assert.equal(worked(open), c.main.name);
  await owner(`/workspaces/${id}/who`, { who: 'all', agent: String(c.a.id) });
  assert.deepEqual([open, done, person2].map(worked), ['Staff assistant', c.main.name, 'Ana']);
  // A person's message on it goes to that assistant and is not refused.
  await c.tasks.message(open, 'How is it going?', { by: 1 });
  for (let i = 0; i < 100 && !c.db.prepare("SELECT 1 FROM task_runs WHERE task_id = ?").get(getTask(c.db, open).id); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(c.db.prepare('SELECT 1 FROM task_runs WHERE task_id = ?').get(getTask(c.db, open).id));
  // Switched on later, in Admin settings.
  const office = ensureTag(c.db, 'Office', 'brand').brand_id;
  T.saveTeam(c.db, office, { entry: 'open' }, 1);
  const later = (await c.tasks.create({ brand: 'Office', title: 't', brief: 'b', start: false })).ref;
  saveAgentAccess(c.db, c.a.id, { limited: true, workspaces: [c.shop, id, office] });
  assert.equal((await owner(`/admin/teams/${office}`, { name: 'Office', entry: 'open', new_tasks: 'team', owner_view: 'logged', own_agent: '1', default_worker: `agent:${c.a.id}`, assign_to: 'both' })).status, 303);
  assert.equal(worked(later), 'Staff assistant');
  // Removing it goes through; its workspaces' tasks are not pushed onto the owner's own assistant.
  const gone = await owner(`/admin/agents/${c.a.id}/remove`, { ok: '1' });
  assert.equal(gone.status, 303);
  assert.match(decodeURIComponent(gone.to), /Van hire/);
  assert.match(decodeURIComponent(gone.to), /wait until you choose its next assistant/);
  assert.equal(agentById(c.db, c.a.id), null);
  const next = addAgent(c.db, { name: 'Next one', kind: 'hermes' });
  saveAgentAccess(c.db, next.id, { limited: true, workspaces: [id] });
  c.db.prepare("INSERT INTO connections (key, settings, updated_at) VALUES (?, '{}', 1)").run(`agent:${next.key}`);
  saveWorkspaceRule(c.db, id, { default_worker: `agent:${next.id}` });
  assert.equal(worked(open), 'Next one');
});

test('writing on a finished task sends it to the assistant its workspace has now', async (t) => {
  const c = await managed(t);
  const { id } = await c.made('Van hire');
  const file = async (title) => (await c.tasks.create({ brand: 'Van hire', title, brief: 'b', start: false, owner: String(c.id.Ana) })).ref;
  const [byAna, byApp, left] = [await file('One'), await file('Two'), await file('Three')];
  c.db.prepare("UPDATE tasks SET status = 'done', worker = NULL WHERE brand_id = ?").run(id);
  await (await c.as('owner'))(`/workspaces/${id}/who`, { who: 'all', agent: String(c.a.id) });
  T.setPeople(c.db, id, [c.id.Ana], 1);
  const worked = (ref) => workerOf(c.db, getTask(c.db, ref)).name;
  assert.equal(worked(byAna), c.main.name, 'the finished record stays as it was');
  // Ana may not use the owner's own assistant, and isn't told she can't use it.
  const r = await (await c.as('ana'))(`/t/${byAna}/message`, { text: 'One more thing' }, 'application/json');
  assert.equal(r.status, 200, r.text);
  await c.tasks.message(byApp, 'And this', { by: 1 });
  const ran = (ref) => c.db.prepare('SELECT 1 FROM task_runs WHERE task_id = ?').get(getTask(c.db, ref).id);
  for (let i = 0; i < 100 && !(ran(byAna) && ran(byApp)); i++) await new Promise((x) => setTimeout(x, 20));
  assert.ok(ran(byAna) && ran(byApp));
  assert.deepEqual([byAna, byApp, left].map(worked), ['Staff assistant', 'Staff assistant', c.main.name]);
  assert.notEqual(getTask(c.db, byApp).status, 'needs_you');
});

test('the staff assistant being away never hands staff\'s work to the owner\'s one unasked', async (t) => {
  const c = await managed(t);
  const owner = await c.as('owner');
  const { id } = await c.made('Van hire');
  const who = `/workspaces/${id}/who`;
  const away = {
    paused: () => c.db.prepare('UPDATE agents SET paused_at = 1 WHERE id = ?').run(c.a.id),
    'not connected': () => {
      c.db.prepare('UPDATE agents SET paused_at = NULL WHERE id = ?').run(c.a.id);
      c.db.prepare('DELETE FROM connections WHERE key = ?').run(`agent:${c.a.key}`);
    },
  };
  for (const [why, make] of Object.entries(away)) {
    make();
    const page = (await owner(who)).text;
    assert.match(page, /Which assistant works here/, why);
    assert.match(page, new RegExp(`value="${c.a.id}" disabled`), why);
    // What the page sends with nothing picked, an old page naming it, and the form in Admin settings, old and new.
    const form = { name: 'Lettings', entry: 'open', new_tasks: 'team', owner_view: 'logged' };
    for (const [path, body] of [[who, { who: 'all' }], [who, { who: 'some', people: String(c.id.Ana) }], [who, { who: 'all', agent: String(c.a.id) }], ['/admin/teams/new', form], ['/admin/teams/new', { ...form, own_agent: '0' }]]) {
      const r = await owner(path, body);
      assert.equal(r.status, 400, `${why} ${path}`);
      assert.match(r.text, new RegExp(`Staff assistant is ${why}`), `${why} ${path}`);
    }
    const fresh = (await owner('/admin/teams?team=new')).text;
    assert.equal(picked(fresh), undefined, 'open to everyone, so none is picked');
    assert.match(fresh, /Which assistant works here/);
    assert.equal(findTag(c.db, 'Lettings'), null);
    assert.equal(T.needsAsking(c.db).length, 1);
    assert.equal(T.team(c.db, id).entry, 'hidden');
  }
  // One for owners alone is still saved, and so is the main one when the owner picks it himself.
  assert.equal((await owner(who, { who: 'owners', agent: 'main' })).status, 303);
  assert.equal(teamAgent(c.db, id).id, c.main.id);
});

test('a staff assistant that is paused or not connected is named, and staff\'s work never lands on the owner\'s own unasked', async (t) => {
  for (const [stop, says] of [
    [(c) => c.db.prepare('UPDATE agents SET paused_at = 1 WHERE id = ?').run(c.a.id), /Staff assistant is paused, so it can&#39;t be picked until you carry it on in Admin settings, Agents\./],
    [(c) => c.db.prepare('DELETE FROM connections WHERE key = ?').run(`agent:${c.a.key}`), /Staff assistant is not connected, so it can&#39;t be picked until you connect it in Admin settings, Agents\./],
  ]) {
    const c = await managed(t);
    stop(c);
    const owner = await c.as('owner');
    // The page after the +, and the one behind the card for a workspace an assistant made.
    const go = JSON.parse((await owner('/manage', { m: 'workspace:', do: 'add', value: 'Van hire' }, 'application/json')).text).go;
    const id = findTag(c.db, 'Van hire').brand_id;
    const made = (await c.made('Made by it')).id;
    for (const [at, w] of [[go, id], [`/workspaces/${made}/who`, made]]) {
      const page = (await owner(at)).text;
      assert.match(page, /Which assistant works here/);
      assert.match(page, new RegExp(`name="agent" value="${c.a.id}" disabled`));
      assert.equal(picked(page), undefined, 'neither starts chosen');
      for (const who of [{ who: 'all' }, { who: 'some', people: String(c.id.Bo) }]) {
        const r = await owner(at, who);
        assert.equal(r.status, 400);
        assert.match(r.text, says);
      }
      const forced = await owner(at, { who: 'all', agent: String(c.a.id) });
      assert.equal(forced.status, 400, 'nor can it be sent');
      assert.match(forced.text, says);
      assert.equal(T.team(c.db, w).entry, 'hidden');
      assert.deepEqual(T.peopleIn(c.db, w).filter((p) => p !== 1), []);
    }
    assert.equal(T.needsAsking(c.db).length, 2, 'both still ask');
    // Owners only saves as it did, sent with or without the question.
    assert.equal((await owner(go, { who: 'owners' })).status, 303);
    assert.equal(teamAgent(c.db, id).id, c.main.id);
    // The owner's own, picked by them, is their choice.
    assert.equal((await owner(`/workspaces/${made}/who`, { who: 'all', agent: 'main' })).status, 303);
    // Admin settings, a new one: also from a page opened before there was a second assistant.
    const form = { name: 'Lettings', new_tasks: 'team', owner_view: 'logged' };
    assert.match((await owner('/admin/teams?team=new')).text, /Which assistant works here/);
    for (const o of [{ entry: 'open' }, { entry: 'open', own_agent: '0' }, { entry: 'closed', people: String(c.id.Bo) }, { entry: 'closed', share_to: String(c.shop) }]) {
      const r = await owner('/admin/teams/new', { ...form, ...o });
      assert.equal(r.status, 400, JSON.stringify(o));
      assert.match(r.text, says);
      assert.equal(findTag(c.db, 'Lettings'), null, 'nothing made');
    }
    assert.equal((await owner('/admin/teams/new', { ...form, entry: 'hidden', people: '1' })).status, 303);
  }
});

test('opening an owners\' workspace to staff asks which assistant works there, whichever way it is done', async (t) => {
  const c = await managed(t);
  const owner = await c.as('owner');
  const d = ensureTag(c.db, 'Directors', 'brand').brand_id;
  T.saveTeam(c.db, d, { entry: 'hidden' }, 1);
  const ref = (await c.tasks.create({ brand: 'Directors', title: 't', brief: 'b', start: false })).ref;
  const base = { name: 'Directors', entry: 'hidden', new_tasks: 'team', owner_view: 'logged', own_agent: '0', assign_to: 'agent', default_worker: '' };
  assert.equal((await owner(`/admin/teams/${d}`, { ...base, new_tasks: 'private' })).status, 303, 'a change that shows it to nobody new just saves');
  const before = T.team(c.db, d);
  for (const o of [{ entry: 'open' }, { people: String(c.id.Ana) }, { share_to: String(c.shop) }]) {
    const r = await owner(`/admin/teams/${d}`, { ...base, ...o });
    assert.equal(r.status, 400, JSON.stringify(o));
    assert.match(r.text, /Choose which assistant works here/);
    assert.match(r.text, /<legend>Which assistant works here<\/legend><p[^>]*>Not saved yet\./);
    assert.match(r.text, /name="agent" value="main" required autofocus/, 'and the page opens at the question');
    assert.equal(picked(r.text), String(c.a.id), 'the staff one is ready, so it starts there');
    assert.match(r.text, /<option value="agent" selected>/, 'the rest of the form is as it was sent');
    assert.deepEqual(T.team(c.db, d), before);
    assert.deepEqual([T.peopleIn(c.db, d), T.sharesOf(c.db, d)], [[], []]);
  }
  // From a person's own card, or by making a company owner staff.
  const card = { name: 'Bo', role: 'member', teams_shown: '1', standing: '', may_use_agent: '1' };
  const r = await owner(`/people/${c.id.Bo}`, { ...card, team: String(d) });
  assert.equal(r.status, 400);
  assert.match(r.text, /Only company owners see Directors so far, with .+ doing the work there\. Untick Directors and save/);
  assert.deepEqual(T.peopleIn(c.db, d), []);
  T.setStanding(c.db, c.id.Bo, 'owner', 1);
  T.setPeople(c.db, d, [c.id.Bo], 1);
  assert.equal((await owner(`/people/${c.id.Bo}`, { ...card, team: String(d) })).status, 400);
  assert.ok(T.isOwner(c.db, c.id.Bo));
  assert.equal((await owner(`/people/${c.id.Bo}`, card)).status, 303, 'unticked, as it says, it saves');
  // Paused: named, and the choice is there. Carried on: chosen, and its open tasks go with it.
  c.db.prepare('UPDATE agents SET paused_at = 1 WHERE id = ?').run(c.a.id);
  const off = await owner(`/admin/teams/${d}`, { ...base, entry: 'open' });
  assert.match(off.text, /Staff assistant is paused, so it can&#39;t be picked/);
  assert.equal(picked(off.text), undefined);
  c.db.prepare('UPDATE agents SET paused_at = NULL WHERE id = ?').run(c.a.id);
  const asked = { ...base };
  delete asked.own_agent;
  assert.equal((await owner(`/admin/teams/${d}`, { ...asked, entry: 'open', agent: String(c.a.id) })).status, 303);
  assert.equal(teamAgent(c.db, d).id, c.a.id);
  assert.equal(workerOf(c.db, getTask(c.db, ref)).id, c.a.id);
  // Back to the owner's own while staff see it: asked once more, by name, and saved when picked.
  const back = await owner(`/admin/teams/${d}`, { ...base, entry: 'open' });
  assert.equal(back.status, 400);
  assert.match(back.text, /Not saved yet\. This workspace is for more people than company owners, so choose who works here\./, 'true here too, where nobody new will see it');
  assert.equal((await owner(`/admin/teams/${d}`, { ...asked, entry: 'open', agent: 'main', default_worker: `agent:${c.a.id}` })).status, 303);
  assert.equal(teamAgent(c.db, d).id, c.main.id);
  // Picked once, it isn't asked again.
  assert.equal((await owner(`/admin/teams/${d}`, { ...base, entry: 'open', people: String(c.id.Ana) })).status, 303);
});

test('with one assistant nothing is asked', async (t) => {
  const c = await start(t);
  const owner = await c.as('owner');
  const d = ensureTag(c.db, 'Directors', 'brand').brand_id;
  T.saveTeam(c.db, d, { entry: 'hidden' }, 1);
  const { id } = await c.made();
  assert.doesNotMatch((await owner(`/workspaces/${id}/who`)).text, /Which assistant works here/);
  assert.equal((await owner(`/workspaces/${id}/who`, { who: 'all' })).status, 303);
  assert.equal((await owner(`/admin/teams/${d}`, { name: 'Directors', entry: 'open', new_tasks: 'team', owner_view: 'logged', own_agent: '0' })).status, 303);
  assert.equal((await owner(`/people/${c.id.Bo}`, { name: 'Bo', role: 'member', teams_shown: '1', standing: '', team: String(d) })).status, 303);
  // One that isn't kept to chosen workspaces is nobody's own, so it changes nothing here.
  addAgent(c.db, { name: 'Helper', kind: 'hermes' });
  assert.equal((await owner('/admin/teams/new', { name: 'By hand', entry: 'open', new_tasks: 'team', owner_view: 'logged', own_agent: '0' })).status, 303);
});
