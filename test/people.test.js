import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { createNotifier } from '../src/notify.js';
import { createTaskService } from '../src/tasks.js';
import { getTask, listTasks, needsCounts, statusCounts } from '../src/db.js';
import { withViewer } from '../src/viewer.js';
import { accountOwnerId, canSee, mainAgent, person, savePerson, saveWorkspaceRule, taskMessages, taskPeople } from '../src/people.js';
import { fakeAgent, quiet, settling, setup, until } from './helpers.js';

// People, access, owner, worker and watchers.

const PW = 'correct horse battery staple';
const MCP = 'mcp-key-for-tests';

async function people(ctx = setup()) {
  await setOwner(ctx.db, 'owner@example.test', PW);
  const priya = await addPerson(ctx.db, { email: 'priya@example.test', name: 'Priya', role: 'member', password: PW });
  const kate = await addPerson(ctx.db, { email: 'kate@example.test', name: 'Kate', role: 'member', password: PW });
  const sc = ctx.db.prepare("SELECT id FROM brands WHERE key = 'SC'").get().id;
  return { ...ctx, priya, kate, sc, owner: accountOwnerId(ctx.db) };
}

async function serve(t, ctx) {
  t.after(() => ctx.tasks.stop());
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 1 });
  const a = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, mcpToken: MCP, urgentToken: 'u', log: quiet });
  const server = await new Promise((r) => {
    const s = a.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = async (email) => {
    const r = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: new URLSearchParams({ email, password: PW, next: '/' }) });
    return r.headers.get('set-cookie').split(';')[0];
  };
  const routes = [];
  for (const layer of a.router.stack) {
    if (!layer.route) continue;
    for (const p of [].concat(layer.route.path)) for (const m of Object.keys(layer.route.methods)) if (['get', 'post', 'put', 'patch', 'delete'].includes(m)) routes.push({ method: m.toUpperCase(), path: p });
  }
  return { base, login, routes };
}

test('setting the owner keeps everyone else; only the owner\'s devices sign out', async () => {
  const { db, priya, owner } = await people();
  db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?), (?, ?, ?, ?)').run('a', owner, 1, Date.now() + 1e9, 'b', priya, 1, Date.now() + 1e9);
  await setOwner(db, 'new-owner@example.test', PW);
  assert.equal(accountOwnerId(db), owner, 'the owner keeps their id (and so their tasks)');
  assert.equal(person(db, owner).email, 'new-owner@example.test');
  assert.ok(person(db, priya), 'Priya kept his login');
  assert.deepEqual(db.prepare('SELECT user_id FROM sessions').all().map((r) => r.user_id), [priya]);
  await assert.rejects(setOwner(db, 'priya@example.test', PW), /another person's login/);
  assert.throws(() => savePerson(db, owner, { role: 'member' }), /always an admin/);
});

test('a new task: owned by the account owner, worked by the main agent, nothing stored for either', async () => {
  const { db, tasks } = await people();
  const { ref } = await tasks.create({ brand: 'SC', title: 'Plain task', brief: 'Do it' });
  const t = db.prepare('SELECT owner_id, worker FROM tasks WHERE ref = ?').get(ref);
  assert.deepEqual(t, { owner_id: null, worker: null });
  const pub = tasks.publicTask(getTask(db, ref));
  assert.equal(pub.worker, `${mainAgent(db).name} (agent)`);
  assert.equal(pub.watchers, undefined);
  tasks.stop();
});

test('a member sees only their workspaces, processes and the tasks they own, work or watch', async () => {
  const { db, tasks, priya, sc } = await people();
  const mine = await tasks.create({ brand: 'SC', title: 'SC task', brief: 'x', start: false });
  const other = await tasks.create({ brand: 'HC', title: 'HC task', brief: 'x', start: false });
  const watched = await tasks.create({ brand: 'LL', title: 'Watched task', brief: 'x', start: false, watchers: ['Priya'] });
  savePerson(db, priya, { access: { workspace: [String(sc)] } });
  const me = { id: priya, role: 'member' };
  const seen = withViewer(me, () => listTasks(db, {}).map((t) => t.ref).sort());
  assert.deepEqual(seen, [mine.ref, watched.ref].sort());
  assert.equal(withViewer(me, () => statusCounts(db).working), 2);
  assert.equal(canSee(db, me, getTask(db, other.ref)), false);
  // An admin, or the app itself (no one looking), sees all three.
  assert.equal(listTasks(db, {}).length, 3);
  tasks.stop();
});

test('Needs you counts what waits on the person looking: the tasks they own', async () => {
  const { db, tasks, priya, owner } = await people();
  const a = await tasks.create({ brand: 'SC', title: 'Alex asks', brief: 'x', start: false });
  const b = await tasks.create({ brand: 'SC', title: 'Priya asks', brief: 'x', start: false, owner: 'Priya' });
  for (const r of [a.ref, b.ref]) tasks.update(r, { status: 'needs_you', needs: 'Pick one', summary: 's' });
  assert.equal(withViewer({ id: owner, role: 'admin' }, () => needsCounts(db).total), 1);
  assert.equal(withViewer({ id: priya, role: 'member' }, () => needsCounts(db).total), 1);
  assert.equal(needsCounts(db).total, 2, 'outside a request: everything');
  tasks.stop();
});

test('a task a person works: no agent turns, messages stay on the task, they move it on, the owner approves', async () => {
  const ctx = await people();
  const { db, tasks, adapter, priya } = ctx;
  const { ref } = await tasks.create({ brand: 'SC', title: 'For Priya', brief: 'Call the venue', worker: 'Priya' });
  assert.equal(adapter.runs.length, 0, 'the agent never started');
  assert.equal(adapter.sessions.length, 0, 'no agent session made');
  const r = await tasks.message(ref, 'Any news?', { user: { id: accountOwnerId(db) } });
  assert.equal(r.kept, true);
  assert.equal(taskMessages(db, getTask(db, ref).id).length, 1);
  tasks.personStatus(ref, 'needs_you', 'Which date do you prefer?', { id: priya });
  assert.equal(getTask(db, ref).status, 'needs_you');
  // The owner's answer puts it back to Priya.
  await tasks.message(ref, 'The 12th', { user: { id: accountOwnerId(db) } });
  assert.equal(getTask(db, ref).status, 'working');
  // A routine's note is kept on the task for Priya; it never wakes the agent.
  const n = await tasks.note(ref, 'The venue called back', { source: 'Inbox routine' });
  assert.equal(n.kept, true);
  assert.equal(tasks.keptNotes(getTask(db, ref).id).length, 1);
  tasks.personStatus(ref, 'review', 'Booked for the 12th', { id: priya });
  tasks.approve(ref);
  assert.equal(getTask(db, ref).status, 'done');
  assert.equal(adapter.runs.length, 0);
  tasks.stop();
});

test('handing a person\'s task to the agent starts it with what was said; handing it back stops its turns', async () => {
  const { db, tasks, adapter } = await people();
  const { ref } = await tasks.create({ brand: 'SC', title: 'Handover', brief: 'Find three venues', worker: 'Priya' });
  await tasks.message(ref, 'Only ones near London', { user: { id: accountOwnerId(db) } });
  tasks.assign(ref, { worker: `agent:${mainAgent(db).id}` }, { by: { id: accountOwnerId(db) } });
  await until(() => adapter.runs.length === 1);
  assert.match(JSON.stringify(adapter.runs[0].input), /Find three venues/);
  assert.match(JSON.stringify(adapter.runs[0].input), /Only ones near London/);
  assert.match(JSON.stringify(adapter.runs[0].input), /handed this task to you, Assistant \(Priya was working it\)/);
  tasks.assign(ref, { worker: 'Kate' });
  assert.equal(taskPeople(db, getTask(db, ref)).worker.name, 'Kate');
  tasks.stop();
});

test('workspaces decide who new tasks go to; a worker that breaks the rule is refused', async () => {
  const { db, tasks, sc, priya } = await people();
  saveWorkspaceRule(db, sc, { assign_to: 'person', default_owner: 'Priya', default_worker: 'Kate' });
  const { ref } = await tasks.create({ brand: 'SC', title: 'Default roles', brief: 'x' });
  const p = taskPeople(db, getTask(db, ref));
  assert.equal(p.owner.id, priya);
  assert.equal(p.worker.name, 'Kate');
  await assert.rejects(tasks.create({ brand: 'SC', title: 'Agent here', brief: 'x', worker: mainAgent(db).name }), /go to a person/);
  saveWorkspaceRule(db, sc, { assign_to: 'agent', default_owner: '', default_worker: '' });
  await assert.rejects(tasks.create({ brand: 'SC', title: 'Person here', brief: 'x', worker: 'Kate' }), /go to an agent/);
  tasks.stop();
});

test('the run rules name the task\'s real owner and its watchers; a one-person task reads as before', async () => {
  const { db, tasks, adapter } = await people();
  await tasks.create({ brand: 'SC', title: 'Mine', brief: 'Do it' });
  await until(() => adapter.runs.length === 1);
  assert.doesNotMatch(adapter.runs[0].instructions, /This task is owned by/);
  await tasks.create({ brand: 'SC', title: 'Kate owns', brief: 'Do it', owner: 'Kate', watchers: ['Priya'] });
  await until(() => adapter.runs.length === 2);
  assert.match(adapter.runs[1].instructions, /This task is owned by Kate/);
  assert.match(adapter.runs[1].instructions, /Watching it: Priya/);
  assert.match(adapter.runs[1].instructions, /exactly what Kate must do/);
  void db;
  tasks.stop();
});

test('alerts reach the owner\'s and the watchers\' devices only; a note to a person reaches theirs', async () => {
  const ctx = await people();
  const { db, priya, kate } = ctx;
  const pushes = [];
  const sender = { setVapidDetails() {}, async sendNotification(sub, body) {
    pushes.push({ to: sub.endpoint.split('/').pop(), body: JSON.parse(body) });
  } };
  const telegram = { send: async () => true };
  const notifier = createNotifier({ db, telegram, baseUrl: 'https://app.test', vapid: { publicKey: 'pk', privateKey: 'sk' }, sender, log: quiet, sweepDelayMs: 5, quietEveryMs: 0 });
  const tasks = settling(createTaskService({ db, adapter: fakeAgent(), telegram, notifier, baseUrl: 'https://app.test', log: quiet, pollMs: 10 }));
  const sub = (name, user) => notifier.subscribe({ endpoint: `https://fcm.googleapis.com/fcm/send/${name}`, keys: { p256dh: 'a', auth: 'b' } }, 'Mozilla/5.0 (Macintosh) Chrome/131.0', user);
  sub('owner', accountOwnerId(db));
  sub('priya', priya);
  sub('kate', kate);
  db.prepare('UPDATE push_subs SET last_ok_at = ?').run(Date.now());
  const { ref } = await tasks.create({ brand: 'SC', title: 'Watched', brief: 'x', start: false, watchers: ['Priya'] });
  tasks.update(ref, { status: 'needs_you', needs: 'Pick one', summary: 's' });
  // The alert is the owner's (with its buttons); a watcher follows it as they chose (status
  // changes by default), as a note without the owner's buttons.
  await until(() => pushes.some((p) => p.to === 'priya' && p.body.url === `/t/${ref}`));
  const got = pushes.filter((p) => p.body.tag === ref).map((p) => p.to).sort();
  assert.deepEqual(got, ['owner']);
  const note = pushes.find((p) => p.to === 'priya' && p.body.url === `/t/${ref}`);
  assert.match(note.body.body, /^Needs .*Pick one/);
  assert.deepEqual(note.body.actions, []);
  assert.ok(!pushes.some((p) => p.to === 'kate' && p.body.url === `/t/${ref}`));
  const t2 = await tasks.create({ brand: 'SC', title: 'For Kate', brief: 'x', worker: 'Kate' });
  await until(() => pushes.some((p) => p.to === 'kate' && /New task for you/.test(p.body.body)));
  assert.ok(!pushes.some((p) => p.to !== 'kate' && /New task for you: For Kate/.test(p.body.body)));
  void t2;
  tasks.stop();
});

test('over the web: a member reaches only their own work; the owner manages people', async (t) => {
  const ctx = await people();
  const { db, tasks, priya, sc } = ctx;
  const { base, login, routes } = await serve(t, ctx);
  const mine = await tasks.create({ brand: 'SC', title: 'SC visible', brief: 'x', start: false });
  const other = await tasks.create({ brand: 'HC', title: 'HC hidden', brief: 'x', start: false });
  savePerson(db, priya, { access: { workspace: [String(sc)] }, agents: [] });
  const cookie = await login('priya@example.test');
  const get = (p) => fetch(base + p, { redirect: 'manual', headers: { cookie, Accept: 'text/html' } });
  const post = (p, body) => fetch(base + p, { method: 'POST', redirect: 'manual', headers: { cookie, Origin: base, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await get('/')).status, 200);
  const home = await (await get('/')).text();
  assert.match(home, /SC visible/);
  assert.doesNotMatch(home, /HC hidden/);
  assert.match(home, /href="\/overview"/, 'an Overview of their own workspaces');
  assert.doesNotMatch(await (await get('/overview')).text(), /HC hidden/);
  assert.doesNotMatch(home, /href="\/(routines|processes|usage|chats)/, 'no admin areas in a member\'s menu');
  assert.equal((await get(`/t/${mine.ref}`)).status, 200);
  assert.equal((await get(`/t/${other.ref}`)).status, 404);
  for (const p of ['/routines', '/processes', '/usage', '/people', '/admin', '/admin/people', '/admin/agents', '/admin/new-tasks', '/admin/connections', '/errors']) assert.equal((await get(p)).status, 403, p);
  // My settings are every person's own.
  assert.equal((await get('/settings')).status, 200);
  // Writing to an agent's task needs that agent allowed; answering and approving are the owner's.
  assert.equal((await post(`/t/${mine.ref}/message`, { text: 'hello' })).status, 403);
  savePerson(db, priya, { agents: [mainAgent(db).id] });
  assert.equal((await post(`/t/${mine.ref}/message`, { text: 'hello' })).status, 200);
  await until(() => ctx.adapter.runs.some((r) => /From Priya, who is not this task's owner/.test(JSON.stringify(r.input))));
  assert.equal((await post(`/t/${mine.ref}/message`, { text: 'Approve', tap: true })).status, 403);
  assert.equal((await post(`/t/${mine.ref}/approve`, {})).status, 403);
  // A question for its owner shows on Priya's side as waiting for the owner, in his Waiting tab, with no answer buttons.
  tasks.update(mine.ref, { status: 'needs_you', needs: 'Pick a date', options: ['Mon', 'Tue'], summary: 's' });
  const page = await (await get(`/t/${mine.ref}`)).text();
  assert.match(page, /Waiting for owner/);
  assert.doesNotMatch(page, /data-opt|class="answers/);
  const waiting = await (await get('/?tab=waiting')).text();
  assert.match(waiting, new RegExp(`/t/${mine.ref}`));
  // His typed words are not the owner's answer: the card stays, and the agent gets them marked as his.
  assert.equal((await post(`/t/${mine.ref}/message`, { text: 'I would go with Tuesday' })).status, 200);
  assert.equal(getTask(db, mine.ref).status, 'needs_you');
  assert.equal(getTask(db, mine.ref).needs, 'Pick a date');
  await until(() => ctx.db.prepare("SELECT 1 FROM queued q JOIN tasks t ON t.id = q.task_id WHERE t.ref = ? AND q.note = 1 AND q.text LIKE '%not their answer%' AND q.text LIKE '%I would go with Tuesday%'").get(mine.ref) || ctx.adapter.runs.some((r) => /not their answer/.test(JSON.stringify(r.input)) && /I would go with Tuesday/.test(JSON.stringify(r.input))));
  assert.equal(getTask(db, mine.ref).status, 'needs_you');
  tasks.update(mine.ref, { status: 'working', summary: 's' });
  // Watching is anyone's own choice.
  assert.equal((await post(`/t/${mine.ref}/people`, { watch: '1' })).status, 200);
  assert.equal(taskPeople(db, getTask(db, mine.ref)).watchers[0].id, priya);
  assert.equal((await post(`/t/${mine.ref}/people`, { owner: 'Priya' })).status, 403, 'a watcher can\'t take ownership');
  // Every route a member is not meant to reach answers 403 or 404, never the page.
  const allowed = /^(\/api\/agent\/cut|\/knows(\/told(\/:id)?|\/:id\/remove|\/said\/:ref\/remove|\/file\/:id\/remove)?|\/|\/queue|\/overview|\/later(\/:id\/:act)?|\/inbox|\/live-list|\/events|\/api\/tab|\/t\/:ref(\/(pane|partial|live|files|:n|:n\/partial|message|approve|snooze|question|people|status|upload|queued\/:id\/:act))?|\/uploads\/:id|\/files\/.*|\/done\/read|\/search|\/api\/search|\/urgent|\/u\/:id\/answer|\/push\/.*|\/api\/errors|\/logout|\/login|\/forgot|\/second-step|\/approvals|\/assistant-browser(\/done|\/ok)?|\/reset\/:token|\/settings(\/test-alert|\/delete-account)?|\/api\/native\/(push-token|action)|\/account-deleted|\/ask.*|\/share(\/tasks)?|\/api\/version|\/healthz|\/manifest\.webmanifest|\/sw\.js|\/favicon\.ico|\/mcp|\/api\/agent\/(may|files(\/:id)?)|\/api\/slots\/.*|\/api\/urgent.*|\/api\/voice\/.*|\/tests\/view|\/manage(\/undo)?|\/archive|\/connections|\/first-steps\/hide)$/; // /manage checks each change itself (manage.test.js)
  const bad = [];
  for (const r of routes) {
    if (allowed.test(r.path)) continue;
    const p = r.path.replace(/:ref/g, mine.ref).replace(/:(\w+)/g, '1');
    const res = await fetch(base + p, { method: r.method, redirect: 'manual', headers: { cookie, Origin: base, 'Content-Type': 'application/json', Accept: 'application/json' }, body: r.method === 'GET' ? undefined : '{}' });
    if (![403, 404].includes(res.status)) bad.push(`${r.method} ${r.path} -> ${res.status}`);
  }
  assert.deepEqual(bad, []);
  // The owner adds a person and sets what they see.
  const admin = await login('owner@example.test');
  const form = (o) => new URLSearchParams(o);
  const add = await fetch(`${base}/people`, { method: 'POST', redirect: 'manual', headers: { cookie: admin, Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' }, body: form({ name: 'Sam', email: 'sam@example.test', password: PW, role: 'member' }) });
  assert.equal(add.status, 303);
  const sam = db.prepare("SELECT id FROM users WHERE email = 'sam@example.test'").get().id;
  // A new member uses no agent until an admin allows one.
  assert.deepEqual(db.prepare('SELECT agent_id FROM user_agents WHERE user_id = ?').all(sam).map((r) => r.agent_id), []);
  const peopleHtml = await (await fetch(`${base}/people`, { headers: { cookie: admin } })).text();
  assert.match(peopleHtml, /Sam/);
  assert.match(peopleHtml, /<h1 class="headline">Admin settings<\/h1>/);
  // Who new tasks go to moved to its own Admin settings tab.
  const newTasksHtml = await (await fetch(`${base}/admin/new-tasks`, { headers: { cookie: admin } })).text();
  assert.match(newTasksHtml, /Who new tasks go to/);
});

test('an Ask box ask by a member files a task they own', async () => {
  const { db, tasks, priya } = await people();
  db.prepare("INSERT INTO asks (id, text, files, started, status, user_id) VALUES ('ask-1', 'Book a van', '[]', ?, 'running', ?)").run(Date.now(), priya);
  const { ref } = await tasks.create({ brand: 'SC', title: 'Book a van', brief: 'x', ask: 'ask-1', start: false });
  assert.equal(taskPeople(db, getTask(db, ref)).owner.id, priya);
  tasks.stop();
});
